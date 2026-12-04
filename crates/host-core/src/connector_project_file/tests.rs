use super::*;
use serde_json::json;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};

struct Fixture {
    _temp: tempfile::TempDir,
    project: PathBuf,
    data: PathBuf,
    outside: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let project = root.join("project");
        let data = project.join("custom-host-data");
        let outside = root.join("project-external");
        fs::create_dir_all(data.join("nested")).unwrap();
        fs::create_dir(&outside).unwrap();
        Self {
            _temp: temp,
            project,
            data,
            outside,
        }
    }

    fn snapshot(&self, path: &str, identity_only: bool) -> Result<Value, Error> {
        run(&self.project, &self.data, snapshot(path, identity_only))
    }

    fn replace(&self, path: &str, before: &Value, replacements: Value) -> Result<Value, Error> {
        let request = serde_json::from_value(json!({
            "action": "replace", "projectId": "1", "path": path,
            "identity": before["identity"], "expectedVersion": before["version"],
            "replacements": replacements,
        }))
        .unwrap();
        run(&self.project, &self.data, request)
    }
}

fn snapshot(path: &str, identity_only: bool) -> Request {
    serde_json::from_value(json!({
        "action": "snapshot", "projectId": "1", "path": path, "identityOnly": identity_only,
    }))
    .unwrap()
}

#[test]
fn rpc_does_not_accept_a_root_or_session() {
    for extra in ["root", "sessionId"] {
        let mut params = json!({"action": "snapshot", "projectId": "1", "path": "notes.txt"});
        params[extra] = json!("ignored");
        assert!(serde_json::from_value::<Request>(params).is_err());
    }
    assert!(serde_json::from_value::<Request>(
        json!({"action": "snapshot", "projectId": 1, "path": "notes.txt"})
    )
    .is_err());
}

#[test]
fn protects_actual_host_data_and_both_name_spellings() {
    let fx = Fixture::new();
    fs::write(fx.data.join("nested/config.txt"), "host").unwrap();
    let data_alias = fx.outside.join("host-alias");
    symlink(&fx.data, &data_alias).unwrap();
    symlink("custom-host-data/nested", fx.project.join("looks-safe")).unwrap();
    for project in [&fx.data, &fx.data.join("nested")] {
        assert_eq!(
            run(project, &data_alias, snapshot("config.txt", false)),
            Err(Error::Forbidden)
        );
    }
    for path in [
        "custom-host-data/nested/config.txt",
        "looks-safe/config.txt",
    ] {
        assert_eq!(
            run(&fx.project, &data_alias, snapshot(path, true)),
            Err(Error::Forbidden)
        );
    }
    fs::write(fx.project.join(".env.example"), "secret").unwrap();
    fs::write(fx.project.join("readme.txt"), "allowed").unwrap();
    symlink(".env.example", fx.project.join("another-name.txt")).unwrap();
    symlink("readme.txt", fx.project.join(".GIT-CREDENTIALS")).unwrap();
    fs::create_dir(fx.project.join(".pi")).unwrap();
    fs::write(fx.project.join(".pi/plan.txt"), "host internals").unwrap();
    for path in [
        "another-name.txt",
        ".GIT-CREDENTIALS",
        ".pi/plan.txt",
        ".ssh/any",
        "../readme.txt",
        "/readme.txt",
        "C:\\readme.txt",
    ] {
        assert_eq!(fx.snapshot(path, false), Err(Error::Forbidden), "{path}");
    }
    assert_eq!(fx.snapshot("readme.txt", false).unwrap()["text"], "allowed");
}

#[test]
fn in_project_links_share_identity_but_external_and_hard_links_are_denied() {
    let fx = Fixture::new();
    fs::create_dir(fx.project.join("nested")).unwrap();
    fs::write(fx.project.join("readme.txt"), "inside").unwrap();
    fs::write(fx.outside.join("notes.txt"), "outside").unwrap();
    symlink("../readme.txt", fx.project.join("nested/relative.txt")).unwrap();
    symlink(
        fx.project.join("readme.txt"),
        fx.project.join("absolute.txt"),
    )
    .unwrap();
    symlink(&fx.outside, fx.project.join("external")).unwrap();
    symlink(fx.project.join("readme.txt"), fx.outside.join("return.txt")).unwrap();
    let before = fx.snapshot("readme.txt", false).unwrap();
    for path in ["nested/relative.txt", "absolute.txt"] {
        let id = fx.snapshot(path, true).unwrap();
        assert_eq!(
            id,
            json!({"identity": before["identity"], "path": "readme.txt"})
        );
    }
    for path in ["external/notes.txt", "external/return.txt"] {
        assert_eq!(fx.snapshot(path, false), Err(Error::Forbidden));
    }
    fs::hard_link(fx.project.join("readme.txt"), fx.project.join("hard.txt")).unwrap();
    assert_eq!(fx.snapshot("hard.txt", true), Err(Error::Forbidden));
    assert_eq!(fx.snapshot("readme.txt", false), Err(Error::Forbidden));
}

#[test]
fn replace_checks_all_ops_and_aliases_then_updates_once_with_bom_and_mode() {
    let fx = Fixture::new();
    let file = fx.project.join("notes.txt");
    let alias = fx.project.join("alias.txt");
    let original = "\u{feff}header\naaa\nfooter";
    fs::write(&file, original).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();
    fs::write(fx.project.join("another.txt"), "footer").unwrap();
    symlink("notes.txt", &alias).unwrap();
    let before = fx.snapshot("notes.txt", false).unwrap();
    assert_eq!(before["text"], original);
    let head = json!({ "path": "notes.txt", "oldText": "header", "newText": "heading\nextra" });
    let overlap = json!({ "path": "alias.txt", "oldText": "aa", "newText": "b" });
    let tail = json!({ "path": "alias.txt", "oldText": "footer", "newText": "end" });
    assert_eq!(
        fx.replace("notes.txt", &before, json!([head, overlap])),
        Err(Error::AmbiguousText)
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), original);
    fs::remove_file(&alias).unwrap();
    symlink("another.txt", &alias).unwrap();
    assert_eq!(
        fx.replace("notes.txt", &before, json!([head, tail])),
        Err(Error::Conflict)
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), original);
    fs::remove_file(&alias).unwrap();
    symlink("notes.txt", &alias).unwrap();
    let replaced = fx
        .replace("notes.txt", &before, json!([head, tail]))
        .unwrap();
    assert_eq!(replaced["numbers"], json!([1, 4]));
    assert_eq!(
        fs::read_to_string(&alias).unwrap(),
        "\u{feff}heading\nextra\naaa\nend"
    );
    assert!(fs::symlink_metadata(&alias).unwrap().is_symlink());
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o640
    );
    assert_eq!(
        fx.snapshot("notes.txt", false).unwrap()["version"],
        replaced["version"]
    );
}

#[test]
fn stale_versions_and_active_writes_conflict_without_blocking_another_file() {
    let fx = Fixture::new();
    fs::write(fx.project.join("first.txt"), "before").unwrap();
    fs::write(fx.project.join("second.txt"), "before").unwrap();
    let first = fx.snapshot("first.txt", false).unwrap();
    let second = fx.snapshot("second.txt", false).unwrap();
    let first_edit = json!([{ "path": "first.txt", "oldText": "before", "newText": "after" }]);
    let second_edit = json!([{ "path": "second.txt", "oldText": "before", "newText": "after" }]);
    let lease = WriteLease::acquire(first["identity"].as_str().unwrap()).unwrap();
    assert_eq!(
        fx.replace("first.txt", &first, first_edit.clone()),
        Err(Error::Conflict)
    );
    assert!(fx.replace("second.txt", &second, second_edit).is_ok());
    drop(lease);
    fs::write(fx.project.join("first.txt"), "before\nconcurrent").unwrap();
    assert_eq!(
        fx.replace("first.txt", &first, first_edit),
        Err(Error::Conflict)
    );
    assert_eq!(
        fs::read_to_string(fx.project.join("first.txt")).unwrap(),
        "before\nconcurrent"
    );
}

#[test]
fn file_limits_and_encoding_errors_are_typed() {
    let fx = Fixture::new();
    fs::write(fx.project.join("bad.txt"), b"binary\0").unwrap();
    fs::write(fx.project.join("bad-utf8.txt"), b"\xff").unwrap();
    fs::write(fx.project.join("large.txt"), vec![b'a'; MAX_BYTES + 1]).unwrap();
    assert_eq!(fx.snapshot("bad.txt", false), Err(Error::InvalidEncoding));
    assert_eq!(
        fx.snapshot("bad-utf8.txt", false),
        Err(Error::InvalidEncoding)
    );
    assert_eq!(fx.snapshot("large.txt", false), Err(Error::TooLarge));
    assert_eq!(fx.snapshot("missing.txt", false), Err(Error::NotFound));
}
