use super::{relative_path, write_json_atomic};
use std::path::PathBuf;

#[test]
fn parses_normal_backup_entries_on_this_platform() {
    assert_eq!(
        relative_path("projects/current.json", false).unwrap(),
        PathBuf::from("projects").join("current.json")
    );
    assert_eq!(
        relative_path("projects/", true).unwrap(),
        PathBuf::from("projects")
    );
    assert!(relative_path("", false).is_err());
}

#[test]
fn writes_a_new_profile_index_in_a_disposable_directory() {
    let directory = std::env::temp_dir().join(format!("alethe-restore-test-{}", nanoid::nanoid!(24)));
    std::fs::create_dir(&directory).unwrap();
    let index = directory.join("profiles.json");
    let body = r#"{"version":1,"profiles":[]}"#;
    let result = write_json_atomic(&index, body).and_then(|_| {
        std::fs::read_to_string(&index).map_err(|err| err.to_string())
    });
    let cleanup = std::fs::remove_dir_all(&directory);
    assert_eq!(result.unwrap(), body);
    cleanup.unwrap();
}
