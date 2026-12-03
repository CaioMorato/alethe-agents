//! Shared RPC policy is data, not executable plugin code. Both native authorization and
//! the trusted renderer use it, and neither accepts capabilities from an RPC caller.
use serde_json::Value;

pub(crate) fn authorize(
    capabilities: &[String],
    method: &str,
    args: &[Value],
) -> Result<(), String> {
    if args.len() > 16 || serde_json::to_vec(args).map_err(|e| e.to_string())?.len() > 1024 * 1024 {
        return Err("sandbox_invalid_arguments".into());
    }
    let policy: Value =
        serde_json::from_str(include_str!("../../src/lib/plugins/sandboxPolicy.json"))
            .map_err(|e| e.to_string())?;
    let required = policy["methods"]
        .as_object()
        .and_then(|m| m.get(method))
        .ok_or_else(|| "sandbox_unknown_method".to_string())?;
    let requested = match method {
        "invoke" => {
            let command = args
                .first()
                .and_then(Value::as_str)
                .ok_or_else(|| "sandbox_invalid_arguments".to_string())?;
            // Raw Tauri plugin/core namespaces must never bypass the typed host bridge.
            if command.is_empty()
                || !command
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
            {
                return Err("sandbox_forbidden_command".into());
            }
            if !policy["allowedInvokeCommands"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(command)))
            {
                return Err("sandbox_forbidden_command".into());
            }
            if policy["forbiddenCommands"]
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(command)))
            {
                return Err("sandbox_forbidden_command".into());
            }
            format!("invoke:{command}")
        }
        "listen" => {
            // A subscribe request prefixes its arguments with the listener's opaque id.
            let event = args
                .get(1)
                .and_then(Value::as_str)
                .ok_or_else(|| "sandbox_invalid_arguments".to_string())?;
            format!("listen:{event}")
        }
        _ => match required.as_str() {
            Some(capability) => capability.to_string(),
            None => return Ok(()),
        },
    };
    if capabilities.iter().any(|capability| {
        capability == &requested
            || capability
                .strip_suffix('*')
                .is_some_and(|prefix| !prefix.is_empty() && requested.starts_with(prefix))
    }) {
        Ok(())
    } else {
        Err(format!("capability_denied:{requested}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn denies_unlisted_methods_and_undeclared_operations() {
        assert!(authorize(&[], "constructor", &[]).is_err());
        assert!(authorize(&[], "workspace.snapshot", &[]).is_err());
        assert!(authorize(&["workspace.read".into()], "workspace.snapshot", &[]).is_ok());
        assert!(authorize(
            &["workspace.read".into()],
            "workspace.openAgentTerminal",
            &[]
        )
        .is_err());
        assert!(authorize(
            &["invoke:*".into()],
            "invoke",
            &[Value::String("spawn_pty".into())]
        )
        .is_err());
        assert!(authorize(
            &["invoke:*".into()],
            "invoke",
            &["plugin:updater|download_and_install".into()]
        )
        .is_err());
        assert!(authorize(
            &["invoke:git_*".into()],
            "invoke",
            &[Value::String("git_status".into())]
        )
        .is_ok());
        assert!(authorize(
            &["listen:speech*".into()],
            "listen",
            &[1.into(), "speech-progress".into()]
        )
        .is_ok());
        assert!(authorize(&[], "listen", &[1.into(), "speech-progress".into()]).is_err());
    }

    #[test]
    fn wildcard_cannot_reach_administrative_commands_or_install_aliases() {
        for command in [
            "plugin_install_from_catalog",
            "install_downloaded_release",
            "wipe_all_app_data",
            "agent_hooks_token",
            "read_text_file",
        ] {
            assert!(
                authorize(&["invoke:*".into()], "invoke", &[command.into()]).is_err(),
                "{command}"
            );
        }
        assert!(authorize(&["invoke:*".into()], "invoke", &["git_status".into()]).is_ok());
    }
}
