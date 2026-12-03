//! Consent is bound to the entire installed package, not just a reusable plugin id.
use sha2::{Digest, Sha256};
use std::{fs, io::Read, path::Path};

pub(crate) fn fingerprint(directory: &Path) -> Result<String, String> {
    fn walk(
        root: &Path,
        directory: &Path,
        hasher: &mut Sha256,
        files: &mut usize,
        bytes: &mut usize,
        nodes: &mut usize,
        depth: usize,
    ) -> Result<(), String> {
        if depth > 16 {
            return Err("plugin_too_deep".into());
        }
        let metadata = fs::symlink_metadata(directory).map_err(|e| e.to_string())?;
        if crate::backup_restore::is_link(&metadata) || !metadata.is_dir() {
            return Err("plugin_unsafe_path".into());
        }
        let mut entries = fs::read_dir(directory)
            .map_err(|e| e.to_string())?
            .take(1001)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        *nodes += entries.len();
        if *nodes > 1000 {
            return Err("plugin_too_many_entries".into());
        }
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            if crate::backup_restore::is_link(&metadata) {
                return Err("plugin_unsafe_path".into());
            }
            if metadata.is_dir() {
                walk(root, &path, hasher, files, bytes, nodes, depth + 1)?;
                continue;
            }
            if !metadata.is_file() {
                return Err("plugin_unsafe_path".into());
            }
            *files += 1;
            if *files > 200 || metadata.len() > (10 * 1024 * 1024 - *bytes) as u64 {
                return Err("plugin_too_large".into());
            }
            let name = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_str()
                .ok_or("plugin_invalid_path")?
                .replace('\\', "/");
            let mut body = Vec::new();
            fs::File::open(&path)
                .map_err(|e| e.to_string())?
                .take((10 * 1024 * 1024 - *bytes + 1) as u64)
                .read_to_end(&mut body)
                .map_err(|e| e.to_string())?;
            *bytes += body.len();
            if *bytes > 10 * 1024 * 1024 {
                return Err("plugin_too_large".into());
            }
            hasher.update((name.len() as u64).to_le_bytes());
            hasher.update(name.as_bytes());
            hasher.update((body.len() as u64).to_le_bytes());
            hasher.update(body);
        }
        Ok(())
    }
    let mut hasher = Sha256::new();
    walk(directory, directory, &mut hasher, &mut 0, &mut 0, &mut 0, 0)?;
    Ok(format!("{:x}", hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn approval_changes_for_code_manifest_and_additional_assets() {
        let root = std::env::temp_dir().join(format!("plugin-digest-{}", nanoid::nanoid!(16)));
        fs::create_dir(&root).unwrap();
        fs::write(root.join("plugin.json"), b"{}").unwrap();
        fs::write(root.join("main.js"), b"old").unwrap();
        let old = fingerprint(&root).unwrap();
        assert_eq!(old, fingerprint(&root).unwrap());
        fs::write(root.join("main.js"), b"new").unwrap();
        assert_ne!(old, fingerprint(&root).unwrap());
        let code = fingerprint(&root).unwrap();
        fs::write(
            root.join("plugin.json"),
            b"{\"capabilities\":[\"invoke:*\"]}",
        )
        .unwrap();
        assert_ne!(code, fingerprint(&root).unwrap());
        let manifest = fingerprint(&root).unwrap();
        fs::write(root.join("other.js"), b"new asset").unwrap();
        assert_ne!(manifest, fingerprint(&root).unwrap());
        fs::remove_dir_all(root).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn never_fingerprints_a_linked_asset_as_trusted_code() {
        let root = std::env::temp_dir().join(format!("plugin-digest-link-{}", nanoid::nanoid!(16)));
        fs::create_dir(&root).unwrap();
        std::os::unix::fs::symlink("/etc/passwd", root.join("entry.js")).unwrap();
        assert!(fingerprint(&root).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
