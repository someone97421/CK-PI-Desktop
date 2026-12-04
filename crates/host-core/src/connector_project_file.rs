use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as SyncMutex, OnceLock};

use serde::Deserialize;
use serde_json::Value;
use tokio::sync::Mutex;

use crate::state::AppState;

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "connector_project_file/unix.rs"]
mod platform;

#[cfg(windows)]
#[path = "connector_project_file/windows.rs"]
mod platform;

const MAX_BYTES: usize = 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Error {
    InvalidArgument,
    Conflict,
    MissingText,
    AmbiguousText,
    Forbidden,
    NotFound,
    InvalidEncoding,
    TooLarge,
    Internal,
}

impl Error {
    pub(crate) fn rpc_parts(&self) -> (i64, &'static str, &'static str) {
        match self {
            Self::InvalidArgument => (-32602, "invalid project file request", "INVALID_ARGUMENT"),
            Self::Conflict => (1008, "file or replacement no longer matches", "CONFLICT"),
            Self::MissingText => (1008, "replacement text not found", "TEXT_NOT_FOUND"),
            Self::AmbiguousText => (
                1008,
                "replacement text matches more than once",
                "TEXT_AMBIGUOUS",
            ),
            Self::Forbidden => (1001, "project file access is not allowed", "FORBIDDEN"),
            Self::NotFound => (1004, "project or file not found", "NOT_FOUND"),
            Self::InvalidEncoding => (
                1002,
                "file edits require NUL-free UTF-8",
                "INVALID_ENCODING",
            ),
            Self::TooLarge => (1002, "project file exceeds 1 MiB", "TOO_LARGE"),
            Self::Internal => (1000, "project file operation failed", "INTERNAL"),
        }
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Snapshot {
        project_id: String,
        path: String,
        #[serde(default)]
        identity_only: bool,
    },
    Replace {
        project_id: String,
        path: String,
        identity: String,
        expected_version: String,
        replacements: Vec<Replacement>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Replacement {
    path: String,
    old_text: String,
    new_text: String,
}

static WRITING: OnceLock<SyncMutex<HashSet<String>>> = OnceLock::new();

struct WriteLease(String);

impl WriteLease {
    fn acquire(identity: &str) -> Result<Self, Error> {
        let mut writing = WRITING
            .get_or_init(SyncMutex::default)
            .lock()
            .map_err(|_| Error::Internal)?;
        if !writing.insert(identity.to_owned()) {
            return Err(Error::Conflict);
        }
        Ok(Self(identity.to_owned()))
    }
}

impl Drop for WriteLease {
    fn drop(&mut self) {
        if let Ok(mut writing) = WRITING.get_or_init(SyncMutex::default).lock() {
            writing.remove(&self.0);
        }
    }
}

pub(crate) async fn handle(state: Arc<Mutex<AppState>>, params: Value) -> Result<Value, Error> {
    let request: Request = serde_json::from_value(params).map_err(|_| Error::InvalidArgument)?;
    let project_id = match &request {
        Request::Snapshot { project_id, .. } | Request::Replace { project_id, .. } => project_id,
    };
    let id = project_id
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0 && project_id.bytes().all(|b| b.is_ascii_digit()))
        .ok_or(Error::InvalidArgument)?;
    let (project, data_dir) = {
        let st = state.lock().await;
        let project = st
            .db
            .project_path(id)
            .map_err(|_| Error::Internal)?
            .ok_or(Error::NotFound)?;
        if project.starts_with(crate::db::REMOTE_PROJECT_PREFIX)
            || !Path::new(&project).is_absolute()
        {
            return Err(Error::Forbidden);
        }
        (PathBuf::from(project), st.data_dir.clone())
    };
    tokio::task::spawn_blocking(move || run(&project, &data_dir, request))
        .await
        .map_err(|_| Error::Internal)?
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn run(project: &Path, data_dir: &Path, request: Request) -> Result<Value, Error> {
    platform::run(project, data_dir, request)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn run(_project: &Path, _data_dir: &Path, _request: Request) -> Result<Value, Error> {
    // No safely anchored, existing-target-only atomic replacement on this platform.
    Err(Error::Forbidden)
}

fn relative_input(path: &str) -> Result<PathBuf, Error> {
    if path.starts_with(['/', '\\'])
        || path.ends_with(['/', '\\'])
        || path.contains(['\0', ':'])
        || path.len() > 4096
    {
        return Err(Error::Forbidden);
    }
    let mut relative = PathBuf::new();
    for part in path.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => return Err(Error::Forbidden),
            _ => relative.push(part),
        }
    }
    if relative.as_os_str().is_empty() {
        return Err(Error::Forbidden);
    }
    check_path(&relative, true)?;
    Ok(relative)
}

fn check_path(path: &Path, leaf: bool) -> Result<(), Error> {
    // 与 plugin-sdk/src/fs-policy.ts 的拒绝项保持一致，同时沿用宿主工具的拒绝项。
    for part in path.components() {
        let std::path::Component::Normal(name) = part else {
            continue;
        };
        let name = name.to_str().ok_or(Error::Forbidden)?;
        let lower = name.to_lowercase();
        if name.contains(['\\', ':'])
            || lower.starts_with(".pi-connector-")
            || matches!(
                lower.as_str(),
                ".git" | ".ssh" | ".aws" | ".gnupg" | ".kube" | ".docker" | ".pi" | ".pi-desktop"
            )
        {
            return Err(Error::Forbidden);
        }
    }
    if let Some(name) = path
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|_| leaf)
    {
        let name = name.to_ascii_lowercase();
        if matches!(
            name.as_str(),
            ".env" | ".npmrc" | ".netrc" | ".pypirc" | ".git-credentials"
        ) || name.starts_with(".env.")
            || ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]
                .iter()
                .any(|prefix| name.starts_with(prefix))
            || [".pem", ".p12", ".pfx", ".keystore"]
                .iter()
                .any(|suffix| name.ends_with(suffix))
            || crate::tools::ignore_rules::is_sensitive_path(path)
        {
            return Err(Error::Forbidden);
        }
    }
    Ok(())
}

fn replace_text(
    mut text: String,
    replacements: &[Replacement],
) -> Result<(String, Vec<usize>), Error> {
    if replacements.is_empty() {
        return Err(Error::InvalidArgument);
    }
    let mut numbers = Vec::with_capacity(replacements.len());
    for Replacement {
        old_text, new_text, ..
    } in replacements
    {
        let Some(first) = old_text.chars().next() else {
            return Err(Error::InvalidArgument);
        };
        if old_text.contains('\0') || new_text.contains('\0') {
            return Err(Error::InvalidEncoding);
        }
        let start = text.find(old_text).ok_or(Error::MissingText)?;
        // Do not skip to the end of the first match: the next match may overlap it.
        let next = start + first.len_utf8();
        if text[next..].contains(old_text) {
            return Err(Error::AmbiguousText);
        }
        let end = start + old_text.len();
        if text.len() - (end - start) + new_text.len() > MAX_BYTES {
            return Err(Error::TooLarge);
        }
        let prefix = &text.as_bytes()[..start];
        numbers.push(
            1 + prefix
                .iter()
                .enumerate()
                .filter(|&(i, b)| {
                    *b == b'\n' || (*b == b'\r' && text.as_bytes().get(i + 1) != Some(&b'\n'))
                })
                .count(),
        );
        text.replace_range(start..end, new_text);
    }
    Ok((text, numbers))
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[path = "connector_project_file/tests.rs"]
mod tests;
