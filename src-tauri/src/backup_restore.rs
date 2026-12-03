//! Bounded, staged ZIP restoration. No archive bytes are written into a live profile until
//! every entry and the projects document have been checked.
use std::collections::BTreeSet;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Seek};
use std::path::{Component, Path, PathBuf};

use zip::ZipArchive;

pub(crate) const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_FILES: usize = 10_000;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MANIFEST: &str = "alethe-backup.json";

fn invalid_path() -> String {
    "backup_invalid_path".into()
}

/// Apply Windows path rules on every OS, so a backup accepted on Linux cannot become
/// an absolute path, alternate stream, device name, or aliased path on Windows.
fn relative_path(name: &str, directory: bool) -> Result<PathBuf, String> {
    if name.is_empty() || name.len() > 1024 || name.starts_with(['/', '\\']) {
        return Err(invalid_path());
    }
    let normalized = name.replace('\\', "/");
    let normalized = if directory {
        normalized.strip_suffix('/').unwrap_or(&normalized)
    } else {
        &normalized
    };
    let segments: Vec<_> = normalized.split('/').collect();
    if segments.len() > 32 {
        return Err(invalid_path());
    }
    for segment in &segments {
        if segment.is_empty()
            || *segment == "."
            || *segment == ".."
            || segment.len() > 255
            || segment.ends_with(['.', ' '])
            || segment
                .chars()
                .any(|c| c.is_control() || "<>:\"|?*".contains(c))
        {
            return Err(invalid_path());
        }
        let stem = segment
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end_matches(' ')
            .to_uppercase();
        if matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|suffix| {
                suffix.len() == 1 && matches!(suffix.as_bytes()[0], b'1'..=b'9')
                    || matches!(suffix, "¹" | "²" | "³")
            })
        }) {
            return Err(invalid_path());
        }
    }
    let path = PathBuf::from(normalized);
    if !path
        .components()
        .all(|part| matches!(part, Component::Normal(_)))
    {
        return Err(invalid_path());
    }
    Ok(path)
}

pub(crate) fn is_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Includes junctions and mount-point reparse tags, not only symbolic links.
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

pub(crate) struct StagedBackup {
    root: PathBuf,
    files: Vec<PathBuf>,
    pub(crate) manifest: Option<Vec<u8>>,
    cleanup: bool,
}

impl Drop for StagedBackup {
    fn drop(&mut self) {
        if self.cleanup {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

impl StagedBackup {
    pub(crate) fn extract<R: Read + Seek>(
        archive: &mut ZipArchive<R>,
        profile: &Path,
        skip: impl Fn(&str) -> bool,
    ) -> Result<Self, String> {
        if archive.len() > MAX_FILES {
            return Err("backup_too_many_files".into());
        }
        let parent = profile.parent().ok_or_else(invalid_path)?;
        let root = parent.join(format!(".backup-restore-{}", nanoid::nanoid!(24)));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&root).map_err(|e| e.to_string())?;
        let mut staged = Self {
            root,
            files: Vec::new(),
            manifest: None,
            cleanup: true,
        };
        let mut private_directory = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            private_directory.mode(0o700);
        }
        private_directory
            .create(staged.root.join("new"))
            .map_err(|e| e.to_string())?;
        let mut seen = BTreeSet::new();
        let mut total = 0u64;
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).map_err(|e| e.to_string())?;
            let entry_name = entry.name().map_err(|e| e.to_string())?;
            let relative = relative_path(&entry_name, entry.is_dir())?;
            let name = relative.to_string_lossy().replace('\\', "/");
            // Case-insensitive aliases are ambiguous when a backup crosses platforms.
            if !seen.insert(name.to_lowercase()) {
                return Err("backup_duplicate_path".into());
            }
            let kind = entry.unix_mode().unwrap_or(0) & 0o170000;
            if !matches!(kind, 0 | 0o100000 | 0o040000)
                || kind == 0o040000 && !entry.is_dir()
                || kind == 0o100000 && entry.is_dir()
            {
                return Err("backup_unsupported_entry".into());
            }
            let limit = if name.eq_ignore_ascii_case(MANIFEST) {
                MAX_MANIFEST_BYTES
            } else {
                MAX_FILE_BYTES
            };
            if entry.size() > limit || entry.size() > MAX_TOTAL_BYTES.saturating_sub(total) {
                return Err("backup_too_large".into());
            }
            // Validate excluded entries too, but never decompress device-bound caches.
            if skip(&name) && !name.eq_ignore_ascii_case(MANIFEST) {
                continue;
            }
            if entry.is_dir() {
                fs::create_dir_all(staged.root.join("new").join(&relative))
                    .map_err(|e| e.to_string())?;
                continue;
            }
            let dest = staged.root.join("new").join(&relative);
            fs::create_dir_all(dest.parent().ok_or_else(invalid_path)?)
                .map_err(|e| e.to_string())?;
            let mut out = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&dest)
                .map_err(|e| e.to_string())?;
            let expected = entry.size();
            let actual = io::copy(
                &mut (&mut entry).take(limit.min(MAX_TOTAL_BYTES - total) + 1),
                &mut out,
            )
            .map_err(|e| format!("backup_invalid_entry:{e}"))?;
            if actual > limit || actual != expected || actual > MAX_TOTAL_BYTES - total {
                return Err("backup_too_large".into());
            }
            total += actual;
            out.sync_all().map_err(|e| e.to_string())?;
            if name.eq_ignore_ascii_case(MANIFEST) {
                if name != MANIFEST {
                    return Err(invalid_path());
                }
                staged.manifest = Some(fs::read(dest).map_err(|e| e.to_string())?);
            } else {
                staged.files.push(relative);
            }
        }
        if !staged.files.contains(&PathBuf::from("projects.json")) {
            return Err("backup_missing_projects".into());
        }
        let mut projects: serde_json::Value = serde_json::from_reader(
            File::open(staged.root.join("new/projects.json")).map_err(|e| e.to_string())?,
        )
        .map_err(|_| "invalid_projects_file".to_string())?;
        if !projects.is_object() {
            return Err("invalid_projects_file".into());
        }
        // Imported settings are data, not consent to start network-facing services.
        if let Some(preferences) = projects
            .get_mut("preferences")
            .and_then(serde_json::Value::as_object_mut)
        {
            preferences.insert("remoteEnabled".into(), false.into());
            if let Some(router) = preferences
                .get_mut("router9")
                .and_then(serde_json::Value::as_object_mut)
            {
                router.insert("autoStart".into(), false.into());
            }
        }
        fs::write(
            staged.root.join("new/projects.json"),
            serde_json::to_vec(&projects).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;

        // Trust is device-local. A backup is never consent to execute any plugin.
        let state_path = PathBuf::from("plugins/state.json");
        let state_file = staged.root.join("new").join(&state_path);
        let mut state: serde_json::Value = fs::read(&state_file)
            .ok()
            .and_then(|body| serde_json::from_slice(&body).ok())
            .filter(|value: &serde_json::Value| value.is_object())
            .unwrap_or_else(|| serde_json::json!({ "disabled": [] }));
        state["enabled"] = serde_json::json!([]);
        state["approvals"] = serde_json::json!({});
        fs::create_dir_all(state_file.parent().ok_or_else(invalid_path)?)
            .map_err(|e| e.to_string())?;
        fs::write(
            &state_file,
            serde_json::to_vec(&state).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        OpenOptions::new()
            .write(true)
            .open(&state_file)
            .and_then(|file| file.sync_all())
            .map_err(|e| e.to_string())?;
        if !staged.files.contains(&state_path) {
            staged.files.push(state_path);
        }
        Ok(staged)
    }

    /// Publishes a complete tree under a new, host-generated profile id. Existing profiles
    /// are never modified, so interruption or concurrent writes cannot destroy their state.
    pub(crate) fn publish_to(&mut self, destination: &Path) -> Result<(), String> {
        if destination.parent() != self.root.parent() || destination.file_name().is_none() {
            return Err("backup_unsafe_destination".into());
        }
        if fs::symlink_metadata(destination).is_ok() {
            return Err("backup_destination_exists".into());
        }
        let parent = destination.parent().ok_or_else(invalid_path)?;
        if is_link(&fs::symlink_metadata(parent).map_err(|e| e.to_string())?) {
            return Err("backup_unsafe_destination".into());
        }
        sync_tree(&self.root.join("new"))?;
        fs::rename(self.root.join("new"), destination).map_err(|e| e.to_string())?;
        sync_directory(parent)
    }
}

fn sync_tree(directory: &Path) -> Result<(), String> {
    for entry in fs::read_dir(directory).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let metadata = fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
        if is_link(&metadata) {
            return Err("backup_unsafe_destination".into());
        }
        if metadata.is_dir() {
            sync_tree(&entry.path())?;
        } else {
            OpenOptions::new()
                .write(true)
                .open(entry.path())
                .and_then(|file| file.sync_all())
                .map_err(|e| e.to_string())?;
        }
    }
    sync_directory(directory)
}

pub(crate) fn sync_directory(directory: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        File::open(directory)
            .and_then(|file| file.sync_all())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(unix))]
    {
        let _ = directory;
        Ok(())
    }
}

pub(crate) fn write_json_atomic(path: &Path, content: &str) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or_else(invalid_path)?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temporary = parent.join(format!(".restore-index-{}.tmp", nanoid::nanoid!(24)));
    let result = (|| {
        let mut out = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|e| e.to_string())?;
        out.write_all(content.as_bytes())
            .map_err(|e| e.to_string())?;
        out.sync_all().map_err(|e| e.to_string())?;
        drop(out);
        fs::rename(&temporary, path).map_err(|e| e.to_string())?;
        sync_directory(parent)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(test)]
#[path = "backup_restore_tests.rs"]
mod tests;
