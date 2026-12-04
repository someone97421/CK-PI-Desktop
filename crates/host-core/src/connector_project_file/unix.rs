use super::{check_path, relative_input, replace_text, Error, Request, WriteLease, MAX_BYTES};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs::{self, File, Metadata, Permissions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

pub(super) fn run(project: &Path, data_dir: &Path, request: Request) -> Result<Value, Error> {
    let scope = Scope::open(project, data_dir)?;
    match request {
        Request::Snapshot {
            path,
            identity_only,
            ..
        } => {
            let target = scope.resolve(&relative_input(&path)?)?;
            let identity = identity(&target.metadata);
            let path = target.path.to_str().ok_or(Error::Forbidden)?;
            if identity_only {
                Ok(json!({ "identity": identity, "path": path }))
            } else {
                let (text, _) = target.read()?;
                let version = version(&text);
                Ok(json!({ "identity": identity, "version": version, "text": text, "path": path }))
            }
        }
        Request::Replace {
            path,
            identity: expected_identity,
            expected_version,
            replacements,
            ..
        } => {
            let path = relative_input(&path)?;
            let aliases = replacements
                .iter()
                .map(|op| relative_input(&op.path))
                .collect::<Result<HashSet<_>, _>>()?;
            let target = scope.resolve(&path)?;
            if identity(&target.metadata) != expected_identity {
                return Err(Error::Conflict);
            }
            let _busy = WriteLease::acquire(&expected_identity)?;
            let (text, metadata) = target.read()?;
            if version(&text) != expected_version {
                return Err(Error::Conflict);
            }
            let (edited, numbers) = replace_text(text, &replacements)?;
            let stage = Stage::create(&target.parent)?;
            let mut updated = stage.create_file()?;
            updated.write_all(edited.as_bytes()).map_err(io_error)?;
            copy_permissions(&target.file, &updated, &metadata)?;
            updated.sync_all().map_err(io_error)?;
            let new_version = version(&edited);

            for alias in aliases {
                let alias = scope.resolve(&alias).map_err(as_recheck_error)?;
                if file_key(&alias.metadata) != file_key(&metadata) {
                    return Err(Error::Conflict);
                }
            }
            let current = scope.resolve(&path).map_err(as_recheck_error)?;
            if current.path != target.path
                || file_key(&current.parent.metadata().map_err(io_error)?)
                    != file_key(&target.parent.metadata().map_err(io_error)?)
            {
                return Err(Error::Conflict);
            }
            let (current_text, current_metadata) = current.read().map_err(as_recheck_error)?;
            if file_key(&current_metadata) != file_key(&metadata)
                || version(&current_text) != expected_version
                || change_stamp(&current_metadata) != change_stamp(&metadata)
            {
                return Err(Error::Conflict);
            }
            stage.commit(&current)?;
            Ok(json!({ "version": new_version, "numbers": numbers }))
        }
    }
}

type FileKey = (u64, u64);

struct Scope {
    root: File,
    root_path: PathBuf,
    protected: File,
    protected_path: PathBuf,
    mount: u64,
}

impl Scope {
    fn open(project: &Path, data_dir: &Path) -> Result<Self, Error> {
        let protected_path = fs::canonicalize(data_dir).map_err(|_| Error::Forbidden)?;
        let protected = absolute_directory(&protected_path, None).map_err(|_| Error::Forbidden)?;
        let root = absolute_directory(
            project,
            Some(file_key(&protected.metadata().map_err(io_error)?)),
        )?;
        let root_path = opened_path(&root)?;
        check_path(&root_path, false)?;
        if root_path.starts_with(&protected_path) {
            return Err(Error::Forbidden);
        }
        let mount = mount_id(&root)?;
        #[cfg(target_os = "linux")]
        check_project_mount(mount)?;
        Ok(Self {
            root,
            root_path,
            protected,
            protected_path,
            mount,
        })
    }

    fn resolve(&self, path: &Path) -> Result<Target, Error> {
        let protected_key = file_key(&self.protected.metadata().map_err(io_error)?);
        let mut stack = vec![self.root.try_clone().map_err(io_error)?];
        let mut names = components(path);
        let mut links = 0;
        while let Some(name) = names.pop_front() {
            if name == ".." {
                if stack.len() == 1 {
                    return Err(Error::Forbidden);
                }
                stack.pop();
                continue;
            }
            if name == "." {
                continue;
            }
            let leaf = names.is_empty();
            check_path(Path::new(&name), leaf)?;
            let name = c_name(&name)?;
            let parent = stack.last().ok_or(Error::Forbidden)?;
            if let Some(link) = read_link(parent, &name)? {
                links += 1;
                let bytes = link.as_os_str().as_bytes();
                if links > 40 || (leaf && (bytes.ends_with(b"/") || bytes.ends_with(b"/."))) {
                    return Err(Error::Forbidden);
                }
                let link = if link.is_absolute() {
                    stack.truncate(1);
                    link.strip_prefix(&self.root_path)
                        .map_err(|_| Error::Forbidden)?
                } else {
                    &link
                };
                for part in components(link).into_iter().rev() {
                    names.push_front(part);
                }
                continue;
            }
            if leaf {
                let file = open_leaf(parent, &name, self.mount)?;
                let metadata = file.metadata().map_err(io_error)?;
                check_regular(&metadata)?;
                let parent_path = opened_path(parent)?;
                let actual = opened_path(&file)?;
                if actual.parent() != Some(parent_path.as_path())
                    || actual.starts_with(&self.protected_path)
                {
                    return Err(Error::Forbidden);
                }
                let path = actual
                    .strip_prefix(&self.root_path)
                    .map_err(|_| Error::Forbidden)?;
                check_path(&actual, true)?;
                return Ok(Target {
                    file,
                    metadata,
                    path: path.to_owned(),
                    parent: stack.pop().ok_or(Error::Forbidden)?,
                    name,
                });
            }
            let directory = open_directory(parent, &name)?;
            let actual = opened_path(&directory)?;
            if mount_id(&directory)? != self.mount
                || file_key(&directory.metadata().map_err(io_error)?) == protected_key
                || !actual.starts_with(&self.root_path)
                || actual.starts_with(&self.protected_path)
            {
                return Err(Error::Forbidden);
            }
            check_path(&actual, false)?;
            stack.push(directory);
        }
        Err(Error::Forbidden)
    }
}

struct Target {
    file: File,
    metadata: Metadata,
    path: PathBuf,
    parent: File,
    name: CString,
}

impl Target {
    fn read(&self) -> Result<(String, Metadata), Error> {
        let mut bytes = Vec::with_capacity(self.metadata.len() as usize);
        (&self.file)
            .take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        if bytes.len() > MAX_BYTES {
            return Err(Error::TooLarge);
        }
        let metadata = self.file.metadata().map_err(io_error)?;
        check_regular(&metadata)?;
        if metadata.len() != bytes.len() as u64
            || change_stamp(&self.metadata) != change_stamp(&metadata)
        {
            return Err(Error::Conflict);
        }
        if bytes.contains(&0) {
            return Err(Error::InvalidEncoding);
        }
        String::from_utf8(bytes)
            .map(|text| (text, metadata))
            .map_err(|_| Error::InvalidEncoding)
    }
}

fn components(path: &Path) -> VecDeque<OsString> {
    path.components()
        .map(|part| part.as_os_str().to_owned())
        .collect()
}

fn c_name(name: &OsStr) -> Result<CString, Error> {
    CString::new(name.as_bytes()).map_err(|_| Error::Forbidden)
}

fn absolute_directory(path: &Path, protect: Option<FileKey>) -> Result<File, Error> {
    let mut directory = File::open("/").map_err(io_error)?;
    let mut parts = path.components();
    if parts.next() != Some(Component::RootDir) {
        return Err(Error::Forbidden);
    }
    if protect == Some(file_key(&directory.metadata().map_err(io_error)?)) {
        return Err(Error::Forbidden);
    }
    for component in parts {
        let Component::Normal(name) = component else {
            return Err(Error::Forbidden);
        };
        directory = open_directory(&directory, &c_name(name)?)?;
        if protect == Some(file_key(&directory.metadata().map_err(io_error)?)) {
            return Err(Error::Forbidden);
        }
    }
    Ok(directory)
}

fn open_directory(parent: &File, name: &CStr) -> Result<File, Error> {
    open_at(parent, name, libc::O_RDONLY | libc::O_DIRECTORY)
}

fn open_at(parent: &File, name: &CStr, flags: i32) -> Result<File, Error> {
    // SAFETY: parent is owned and name is a single NUL-terminated component.
    take_fd(unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_CLOEXEC | libc::O_NOFOLLOW,
        )
    })
}

fn take_fd(fd: RawFd) -> Result<File, Error> {
    if fd < 0 {
        return Err(io_error(io::Error::last_os_error()));
    }
    // SAFETY: a successful open returned a fresh owned descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn read_link(parent: &File, name: &CStr) -> Result<Option<PathBuf>, Error> {
    let mut buf = [0u8; 4096];
    // SAFETY: parent and name are live and the output buffer is writable.
    let size = unsafe {
        libc::readlinkat(
            parent.as_raw_fd(),
            name.as_ptr(),
            buf.as_mut_ptr().cast(),
            buf.len(),
        )
    };
    if size < 0 {
        let error = io::Error::last_os_error();
        return if error.raw_os_error() == Some(libc::EINVAL) {
            Ok(None)
        } else {
            Err(io_error(error))
        };
    }
    if size == 0 || size as usize == buf.len() {
        return Err(Error::Forbidden);
    }
    Ok(Some(PathBuf::from(OsString::from_vec(
        buf[..size as usize].to_vec(),
    ))))
}

#[cfg(target_os = "linux")]
fn open_leaf(parent: &File, name: &CStr, mount: u64) -> Result<File, Error> {
    // O_PATH pins the inode without opening a device/FIFO or following a symlink.
    let pinned = open_at(parent, name, libc::O_PATH)?;
    let metadata = pinned.metadata().map_err(io_error)?;
    check_regular(&metadata)?;
    if mount_id(&pinned)? != mount {
        return Err(Error::Forbidden);
    }
    let opened = File::open(proc_fd(&pinned)).map_err(io_error)?;
    if file_key(&metadata) != file_key(&opened.metadata().map_err(io_error)?) {
        return Err(Error::Conflict);
    }
    Ok(opened)
}

fn entry_stat(parent: &File, name: &CStr) -> Result<libc::stat, Error> {
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: parent and name are live and stat points to writable storage.
    let result = unsafe {
        libc::fstatat(
            parent.as_raw_fd(),
            name.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result < 0 {
        return Err(io_error(io::Error::last_os_error()));
    }
    // SAFETY: successful fstatat initialized the struct.
    Ok(unsafe { stat.assume_init() })
}

#[cfg(target_os = "macos")]
fn open_leaf(parent: &File, name: &CStr, mount: u64) -> Result<File, Error> {
    let stat = entry_stat(parent, name)?;
    if stat.st_mode & libc::S_IFMT != libc::S_IFREG || stat.st_nlink != 1 {
        return Err(Error::Forbidden);
    }
    let file = open_at(parent, name, libc::O_RDONLY | libc::O_NONBLOCK)?;
    let metadata = file.metadata().map_err(io_error)?;
    if metadata.ino() != stat.st_ino || mount_id(&file)? != mount {
        return Err(Error::Conflict);
    }
    Ok(file)
}

#[cfg(target_os = "linux")]
fn proc_fd(file: &File) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

#[cfg(target_os = "linux")]
fn opened_path(file: &File) -> Result<PathBuf, Error> {
    fs::read_link(proc_fd(file)).map_err(|_| Error::Forbidden)
}

#[cfg(target_os = "macos")]
fn opened_path(file: &File) -> Result<PathBuf, Error> {
    let mut path = [0u8; libc::PATH_MAX as usize];
    // SAFETY: F_GETPATH writes at most PATH_MAX bytes to this buffer.
    if unsafe {
        libc::fcntl(
            file.as_raw_fd(),
            libc::F_GETPATH,
            path.as_mut_ptr().cast::<libc::c_char>(),
        )
    } < 0
    {
        return Err(Error::Forbidden);
    }
    let path = CStr::from_bytes_until_nul(&path).map_err(|_| Error::Forbidden)?;
    Ok(PathBuf::from(OsStr::from_bytes(path.to_bytes())))
}

#[cfg(target_os = "linux")]
fn mount_id(file: &File) -> Result<u64, Error> {
    let mut stat = std::mem::MaybeUninit::<libc::statx>::uninit();
    // SAFETY: AT_EMPTY_PATH operates on the descriptor and stat is writable storage.
    let result = unsafe {
        libc::syscall(
            libc::SYS_statx,
            file.as_raw_fd(),
            c"".as_ptr(),
            libc::AT_EMPTY_PATH,
            libc::STATX_MNT_ID,
            stat.as_mut_ptr(),
        )
    };
    if result < 0 {
        return Err(Error::Forbidden);
    }
    // SAFETY: successful statx initialized the struct.
    let stat = unsafe { stat.assume_init() };
    if stat.stx_mask & libc::STATX_MNT_ID == 0 {
        return Err(Error::Forbidden);
    }
    Ok(stat.stx_mnt_id)
}

#[cfg(target_os = "linux")]
fn check_project_mount(mount: u64) -> Result<(), Error> {
    // A registered bind mount of a subtree can hide its original ancestors.
    // Do not treat its apparent project path as proof of the sensitive-path policy.
    let info = fs::read_to_string("/proc/self/mountinfo").map_err(|_| Error::Forbidden)?;
    let root = info.lines().find_map(|line| {
        let mut fields = line.split_ascii_whitespace();
        (fields.next()?.parse::<u64>().ok()? == mount)
            .then(|| fields.nth(2))
            .flatten()
    });
    if root == Some("/") {
        Ok(())
    } else {
        Err(Error::Forbidden)
    }
}

#[cfg(target_os = "macos")]
fn mount_id(file: &File) -> Result<u64, Error> {
    file.metadata().map(|md| md.dev()).map_err(io_error)
}

fn io_error(error: io::Error) -> Error {
    match error.raw_os_error() {
        Some(libc::ENOENT) => Error::NotFound,
        Some(
            libc::EACCES
            | libc::EPERM
            | libc::ELOOP
            | libc::ENOTDIR
            | libc::ENAMETOOLONG
            | libc::EROFS,
        ) => Error::Forbidden,
        _ => Error::Internal,
    }
}

fn as_recheck_error(error: Error) -> Error {
    match error {
        Error::NotFound | Error::InvalidEncoding | Error::TooLarge => Error::Conflict,
        _ => error,
    }
}

fn check_regular(metadata: &Metadata) -> Result<(), Error> {
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(Error::Forbidden);
    }
    if metadata.len() > MAX_BYTES as u64 {
        return Err(Error::TooLarge);
    }
    Ok(())
}

fn file_key(metadata: &Metadata) -> FileKey {
    (metadata.dev(), metadata.ino())
}

fn identity(metadata: &Metadata) -> String {
    format!("unix:{:x}:{:x}", metadata.dev(), metadata.ino())
}

fn change_stamp(metadata: &Metadata) -> (i64, i64, i64, i64) {
    (
        metadata.mtime(),
        metadata.mtime_nsec(),
        metadata.ctime(),
        metadata.ctime_nsec(),
    )
}

fn version(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

struct Stage<'a> {
    parent: &'a File,
    name: CString,
    directory: File,
}

impl<'a> Stage<'a> {
    fn create(parent: &'a File) -> Result<Self, Error> {
        let name = CString::new(format!(".pi-connector-{}", uuid::Uuid::new_v4()))
            .map_err(|_| Error::Internal)?;
        // SAFETY: parent and the generated single-component name are live.
        if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } < 0 {
            return Err(io_error(io::Error::last_os_error()));
        }
        let directory = open_directory(parent, &name)?;
        Ok(Self {
            parent,
            name,
            directory,
        })
    }

    fn create_file(&self) -> Result<File, Error> {
        // SAFETY: stage is anchored by its descriptor and the creation mode is supplied.
        take_fd(unsafe {
            libc::openat(
                self.directory.as_raw_fd(),
                c"edit".as_ptr(),
                libc::O_WRONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_CREAT | libc::O_EXCL,
                0o600 as libc::c_uint,
            )
        })
    }

    fn commit(&self, target: &Target) -> Result<(), Error> {
        let entry = entry_stat(&target.parent, &target.name).map_err(as_recheck_error)?;
        if entry.st_mode & libc::S_IFMT != libc::S_IFREG
            || entry.st_nlink != 1
            || entry.st_dev as u64 != target.metadata.dev()
            || entry.st_ino as u64 != target.metadata.ino()
        {
            return Err(Error::Conflict);
        }
        // Exchange is anchored and requires an existing destination, unlike rename.
        let from = self.directory.as_raw_fd();
        let to = target.parent.as_raw_fd();
        let old = c"edit".as_ptr();
        let new = target.name.as_ptr();
        // SAFETY: all descriptors and names are live for these syscalls.
        #[cfg(target_os = "linux")]
        let status = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                from,
                old,
                to,
                new,
                libc::RENAME_EXCHANGE,
            )
        };
        #[cfg(target_os = "macos")]
        let status = unsafe { libc::renameatx_np(from, old, to, new, libc::RENAME_SWAP) };
        if status == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::ENOSYS | libc::ENOTSUP | libc::EINVAL | libc::EXDEV) => {
                Err(Error::Forbidden)
            }
            _ => Err(as_recheck_error(io_error(error))),
        }
    }
}

impl Drop for Stage<'_> {
    fn drop(&mut self) {
        // SAFETY: cleanup uses the owned directories and only the two fixed names.
        unsafe {
            libc::unlinkat(self.directory.as_raw_fd(), c"edit".as_ptr(), 0);
            libc::unlinkat(
                self.parent.as_raw_fd(),
                self.name.as_ptr(),
                libc::AT_REMOVEDIR,
            );
        }
    }
}

fn copy_permissions(source: &File, dest: &File, original: &Metadata) -> Result<(), Error> {
    if original.mode() & 0o7000 != 0 {
        return Err(Error::Forbidden);
    }
    let current = dest.metadata().map_err(io_error)?;
    if (original.uid(), original.gid()) != (current.uid(), current.gid()) {
        // SAFETY: dest is a live stage file and fchown changes only that inode.
        if unsafe { libc::fchown(dest.as_raw_fd(), original.uid(), original.gid()) } < 0 {
            return Err(io_error(io::Error::last_os_error()));
        }
    }
    dest.set_permissions(Permissions::from_mode(original.mode() & 0o777))
        .map_err(io_error)?;
    copy_acl(source, dest)
}

#[cfg(target_os = "macos")]
fn copy_acl(source: &File, dest: &File) -> Result<(), Error> {
    // SAFETY: both handles are live and the optional copyfile state may be null.
    let status = unsafe {
        libc::fcopyfile(
            source.as_raw_fd(),
            dest.as_raw_fd(),
            std::ptr::null_mut(),
            libc::COPYFILE_ACL,
        )
    };
    if status < 0 {
        return Err(io_error(io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn copy_acl(source: &File, dest: &File) -> Result<(), Error> {
    let name = c"system.posix_acl_access".as_ptr();
    let mut acl = [0u8; 64 * 1024];
    // SAFETY: both handles and the C string are live; the buffer is valid for the supplied length.
    let size =
        unsafe { libc::fgetxattr(source.as_raw_fd(), name, acl.as_mut_ptr().cast(), acl.len()) };
    if size < 0 {
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::ENOTSUP) => return Ok(()),
            Some(libc::ENODATA) => {
                if unsafe { libc::fremovexattr(dest.as_raw_fd(), name) } == 0 {
                    return Ok(());
                }
                let error = io::Error::last_os_error();
                return match error.raw_os_error() {
                    Some(libc::ENODATA | libc::ENOTSUP) => Ok(()),
                    _ => Err(io_error(error)),
                };
            }
            _ => return Err(io_error(error)),
        }
    }
    if unsafe {
        libc::fsetxattr(
            dest.as_raw_fd(),
            name,
            acl.as_ptr().cast(),
            size as usize,
            0,
        )
    } < 0
    {
        return Err(io_error(io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(test)]
mod commit_tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn replacing_parent_with_symlink_cannot_redirect_commit_and_missing_leaf_is_not_created() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let project = root.join("project");
        let parent = project.join("dir");
        let saved = project.join("held");
        let outside = root.join("outside");
        let data = root.join("data");
        fs::create_dir_all(&parent).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::create_dir(&data).unwrap();
        fs::write(parent.join("notes.txt"), "inside").unwrap();
        fs::write(outside.join("notes.txt"), "outside").unwrap();
        let scope = Scope::open(&project, &data).unwrap();
        let target = scope.resolve(Path::new("dir/notes.txt")).unwrap();
        let stage = Stage::create(&target.parent).unwrap();
        stage.create_file().unwrap().write_all(b"edit").unwrap();

        fs::rename(&parent, &saved).unwrap();
        symlink(&outside, &parent).unwrap();
        assert!(matches!(
            scope.resolve(Path::new("dir/notes.txt")),
            Err(Error::Forbidden)
        ));
        fs::remove_file(saved.join("notes.txt")).unwrap();
        assert_eq!(stage.commit(&target), Err(Error::Conflict));
        assert!(!saved.join("notes.txt").exists());
        assert_eq!(
            fs::read_to_string(outside.join("notes.txt")).unwrap(),
            "outside"
        );
    }
}
