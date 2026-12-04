use std::collections::HashSet;
use std::ffi::{c_void, OsStr, OsString};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::mem::size_of;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use windows_sys::Win32::Foundation::{
    RtlNtStatusToDosError, ERROR_ACCESS_DENIED, ERROR_CANT_BREAK_TRANSACTIONAL_DEPENDENCY,
    ERROR_DELETE_PENDING, ERROR_DIRECTORY, ERROR_FILENAME_EXCED_RANGE, ERROR_FILE_NOT_FOUND,
    ERROR_INVALID_FUNCTION, ERROR_INVALID_NAME, ERROR_LOCK_VIOLATION, ERROR_NOT_SUPPORTED,
    ERROR_PATH_NOT_FOUND, ERROR_REPARSE_POINT_ENCOUNTERED, ERROR_SHARING_VIOLATION,
    ERROR_TRANSACTIONAL_CONFLICT, ERROR_WRITE_PROTECT, HANDLE, INVALID_HANDLE_VALUE, NTSTATUS,
    OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE, STATUS_FILE_IS_A_DIRECTORY, STATUS_NOT_A_DIRECTORY,
    STATUS_REPARSE_POINT_ENCOUNTERED, UNICODE_STRING,
};
use windows_sys::Win32::Storage::FileSystem::{
    CommitTransaction, CreateFileTransactedW, CreateTransaction, FileBasicInfo, FileIdInfo,
    FileStandardInfo, GetFileInformationByHandleEx, GetFileType, GetFinalPathNameByHandleW,
    GetVolumeInformationByHandleW, FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO, FILE_INFO_BY_HANDLE_CLASS, FILE_LIST_DIRECTORY,
    FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_READ, FILE_SHARE_WRITE,
    FILE_STANDARD_INFO, FILE_TYPE_DISK, FILE_WRITE_DATA, OPEN_EXISTING, SYNCHRONIZE,
    VOLUME_NAME_GUID,
};

use super::{check_path, relative_input, replace_text, Error, Request, WriteLease, MAX_BYTES};

pub(super) fn run(project: &Path, data_dir: &Path, request: Request) -> Result<Value, Error> {
    let scope = Scope::open(project, data_dir)?;
    match request {
        Request::Snapshot {
            path,
            identity_only,
            ..
        } => {
            let target = scope.resolve(&relative_input(&path)?, false)?;
            let text = read_text(&target.file)?;
            target.verify(&target.file)?;
            let identity = target.key.identity();
            let path = target.relative.to_str().ok_or(Error::Forbidden)?;
            if identity_only {
                Ok(json!({ "identity": identity, "path": path }))
            } else {
                Ok(
                    json!({ "identity": identity, "path": path, "version": version(&text), "text": text }),
                )
            }
        }
        Request::Replace {
            path,
            identity,
            expected_version,
            replacements,
            ..
        } => {
            let path = relative_input(&path)?;
            let aliases = replacements
                .iter()
                .map(|op| relative_input(&op.path))
                .collect::<Result<HashSet<_>, _>>()?;
            let target = scope.resolve(&path, true)?;
            let actual_identity = target.key.identity();
            if actual_identity != identity {
                return Err(Error::Conflict);
            }
            let _lease = WriteLease::acquire(&actual_identity)?;
            let transaction = Transaction::new()?;
            let mut file = transaction
                .open(&target.absolute)
                .map_err(as_recheck_error)?;
            // The Win32 transaction open is name-based and does not create or truncate.
            // Do not read or write through it until it matches the still-pinned original.
            target.verify(&file)?;
            let text = read_text(&file)?;
            if version(&text) != expected_version {
                return Err(Error::Conflict);
            }
            let (edited, numbers) = replace_text(text, &replacements)?;
            file.seek(SeekFrom::Start(0)).map_err(io_error)?;
            file.write_all(edited.as_bytes()).map_err(io_error)?;
            file.set_len(edited.len() as u64).map_err(io_error)?;
            file.sync_all().map_err(io_error)?;

            // The write is still invisible. Recheck all spellings against the original
            // while TxF excludes competing writes and pins its ancestors until commit.
            target.verify(&file)?;
            let mut checked = Vec::new();
            for alias in std::iter::once(path).chain(aliases) {
                let current = scope.resolve(&alias, true).map_err(as_recheck_error)?;
                if current.key != target.key || current.absolute != target.absolute {
                    return Err(Error::Conflict);
                }
                checked.push(current);
            }
            drop(file);
            transaction.commit()?;
            Ok(json!({ "version": version(&edited), "numbers": numbers }))
        }
    }
}

struct Scope {
    project: Directory,
    protected: Directory,
}

impl Scope {
    fn open(project: &Path, data_dir: &Path) -> Result<Self, Error> {
        let protected = Directory::absolute(data_dir, None).map_err(|_| Error::Forbidden)?;
        let project = Directory::absolute(project, Some(&protected))?;
        check_path(&project.absolute, false)?;
        Ok(Self { project, protected })
    }

    fn resolve(&self, path: &Path, allow_write_share: bool) -> Result<Target, Error> {
        let mut parent = &self.project.file;
        let mut parent_path = self.project.absolute.clone();
        let mut pins = Vec::<File>::new();
        let mut parts = path.components().peekable();
        while let Some(Component::Normal(name)) = parts.next() {
            let leaf = parts.peek().is_none();
            let file = open_child(parent, name, !leaf, leaf && allow_write_share)?;
            let (absolute, key) = checked_child(
                &file,
                &parent_path,
                &self.project.key,
                Some(&self.protected),
                !leaf,
            )?;
            check_path(&absolute, leaf)?;
            if leaf {
                regular_info(&file)?;
                let relative = absolute
                    .strip_prefix(&self.project.absolute)
                    .map_err(|_| Error::Forbidden)?
                    .to_owned();
                return Ok(Target {
                    file,
                    key,
                    absolute,
                    relative,
                    _pins: pins,
                });
            }
            parent_path = absolute;
            pins.push(file);
            parent = &pins[pins.len() - 1];
        }
        Err(Error::Forbidden)
    }
}

struct Directory {
    file: File,
    absolute: PathBuf,
    key: FileKey,
    _pins: Vec<File>,
}

impl Directory {
    fn absolute(path: &Path, protected: Option<&Self>) -> Result<Self, Error> {
        let mut parts = path.components();
        let drive = match parts.next() {
            Some(Component::Prefix(p)) => match p.kind() {
                Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
                _ => return Err(Error::Forbidden),
            },
            _ => return Err(Error::Forbidden),
        };
        if parts.next() != Some(Component::RootDir) {
            return Err(Error::Forbidden);
        }
        let mut file = OpenOptions::new()
            .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(format!(r"\\?\{}:\", char::from(drive)))
            .map_err(io_error)?;
        let mut key = entry_key(&file, true)?;
        let mut absolute = opened_path(&file)?;
        // A mapped drive or SUBST must not supply a different namespace root.
        let mut root = absolute.components();
        if !matches!(root.next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Verbatim(n) if n.to_str().is_some_and(|s| s.starts_with("Volume{") && s.ends_with('}'))))
            || root.next() != Some(Component::RootDir)
            || root.next().is_some()
        {
            return Err(Error::Forbidden);
        }
        require_ntfs(&file)?;
        reject_protected(&key, &absolute, protected)?;
        let mut pins = Vec::new();
        for component in parts {
            let Component::Normal(name) = component else {
                return Err(Error::Forbidden);
            };
            let next = open_child(&file, name, true, false)?;
            (absolute, key) = checked_child(&next, &absolute, &key, protected, true)?;
            pins.push(file);
            file = next;
        }
        Ok(Self {
            file,
            absolute,
            key,
            _pins: pins,
        })
    }
}

fn reject_protected(
    key: &FileKey,
    path: &Path,
    protected: Option<&Directory>,
) -> Result<(), Error> {
    if protected.is_some_and(|data| *key == data.key || path.starts_with(&data.absolute)) {
        return Err(Error::Forbidden);
    }
    Ok(())
}

fn checked_child(
    file: &File,
    parent: &Path,
    volume: &FileKey,
    protected: Option<&Directory>,
    directory: bool,
) -> Result<(PathBuf, FileKey), Error> {
    let key = entry_key(file, directory)?;
    let path = opened_path(file)?;
    if key.volume != volume.volume || path.parent() != Some(parent) {
        return Err(Error::Forbidden);
    }
    reject_protected(&key, &path, protected)?;
    let name = path.file_name().ok_or(Error::Forbidden)?;
    component_name(name)?;
    if parent.file_name().is_none() && name.to_str().is_some_and(|s| s.starts_with('$')) {
        return Err(Error::Forbidden);
    }
    Ok((path, key))
}

struct Target {
    file: File,
    key: FileKey,
    absolute: PathBuf,
    relative: PathBuf,
    _pins: Vec<File>,
}

impl Target {
    fn verify(&self, file: &File) -> Result<(), Error> {
        if entry_key(file, false)? != self.key || opened_path(file)? != self.absolute {
            return Err(Error::Conflict);
        }
        regular_info(file)?;
        Ok(())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FileKey {
    volume: u64,
    index: u128,
}

impl FileKey {
    fn identity(self) -> String {
        format!("windows:{:x}:{:x}", self.volume, self.index)
    }
}

fn entry_key(file: &File, directory: bool) -> Result<FileKey, Error> {
    let basic: FILE_BASIC_INFO = information(file, FileBasicInfo)?;
    // SAFETY: File owns the live handle.
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK
        || basic.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE) != 0
        || (basic.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
    {
        return Err(Error::Forbidden);
    }
    let id: FILE_ID_INFO = information(file, FileIdInfo)?;
    Ok(FileKey {
        volume: id.VolumeSerialNumber,
        index: u128::from_le_bytes(id.FileId.Identifier),
    })
}

fn information<T: Default>(file: &File, class: FILE_INFO_BY_HANDLE_CLASS) -> Result<T, Error> {
    let mut info = T::default();
    // SAFETY: callers pair each class with the matching writable Windows structure.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            class,
            (&mut info as *mut T).cast(),
            size_of::<T>() as u32,
        )
    } == 0
    {
        return Err(io_error(io::Error::last_os_error()));
    }
    Ok(info)
}

fn regular_info(file: &File) -> Result<FILE_STANDARD_INFO, Error> {
    let info: FILE_STANDARD_INFO = information(file, FileStandardInfo)?;
    if info.NumberOfLinks != 1 || info.DeletePending || info.Directory || info.EndOfFile < 0 {
        return Err(Error::Forbidden);
    }
    if info.EndOfFile > MAX_BYTES as i64 {
        return Err(Error::TooLarge);
    }
    Ok(info)
}

fn read_text(file: &File) -> Result<String, Error> {
    let before = regular_info(file)?;
    let basic: FILE_BASIC_INFO = information(file, FileBasicInfo)?;
    let mut bytes = Vec::with_capacity(before.EndOfFile as usize);
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    if bytes.len() > MAX_BYTES {
        return Err(Error::TooLarge);
    }
    let after = regular_info(file)?;
    let current: FILE_BASIC_INFO = information(file, FileBasicInfo)?;
    if bytes.len() as i64 != before.EndOfFile
        || before.EndOfFile != after.EndOfFile
        || basic.LastWriteTime != current.LastWriteTime
        || basic.ChangeTime != current.ChangeTime
        || basic.FileAttributes != current.FileAttributes
    {
        return Err(Error::Conflict);
    }
    if bytes.contains(&0) {
        return Err(Error::InvalidEncoding);
    }
    String::from_utf8(bytes).map_err(|_| Error::InvalidEncoding)
}

fn version(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn opened_path(file: &File) -> Result<PathBuf, Error> {
    let mut buffer = vec![0; 260];
    loop {
        // SAFETY: the buffer has the stated length and File owns the live handle.
        let len = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                FILE_NAME_NORMALIZED | VOLUME_NAME_GUID,
            )
        } as usize;
        if len == 0 || len > 32768 {
            return Err(Error::Forbidden);
        }
        if len < buffer.len() {
            return Ok(PathBuf::from(OsString::from_wide(&buffer[..len])));
        }
        buffer.resize(len + 1, 0);
    }
}

fn require_ntfs(file: &File) -> Result<(), Error> {
    let mut filesystem = [0; 16];
    // SAFETY: the handle is live, and the output buffer has its stated size.
    let ok = unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            null_mut(),
            filesystem.as_mut_ptr(),
            filesystem.len() as u32,
        )
    };
    if ok == 0 || !filesystem.starts_with(&[b'N' as u16, b'T' as u16, b'F' as u16, b'S' as u16, 0])
    {
        return Err(Error::Forbidden);
    }
    Ok(())
}

struct Transaction(OwnedHandle);

impl Transaction {
    fn new() -> Result<Self, Error> {
        // SAFETY: all optional inputs are null; the kernel supplies the transaction.
        let handle = unsafe { CreateTransaction(null_mut(), null_mut(), 0, 0, 0, 0, null()) };
        owned(handle).map(Self).map_err(|_| Error::Forbidden)
    }

    fn open(&self, path: &Path) -> Result<File, Error> {
        let name: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        // SAFETY: the canonical volume-GUID path is terminated, and self owns the transaction.
        let handle = unsafe {
            CreateFileTransactedW(
                name.as_ptr(),
                FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                FILE_SHARE_READ,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
                self.0.as_raw_handle(),
                null(),
                null(),
            )
        };
        owned(handle).map(File::from)
    }

    fn commit(&self) -> Result<(), Error> {
        // SAFETY: self owns the active transaction handle. Closing its last
        // handle without a successful commit rolls back any unpublished writes.
        if unsafe { CommitTransaction(self.0.as_raw_handle()) } == 0 {
            return Err(io_error(io::Error::last_os_error()));
        }
        Ok(())
    }
}

fn owned(handle: HANDLE) -> Result<OwnedHandle, Error> {
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(io_error(io::Error::last_os_error()));
    }
    // SAFETY: these APIs return fresh owned handles on success.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn component_name(name: &OsStr) -> Result<Vec<u16>, Error> {
    let name = name.to_str().ok_or(Error::Forbidden)?;
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.contains(['\0', '/', '\\', ':', '<', '>', '"', '|', '?', '*'])
    {
        return Err(Error::Forbidden);
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    {
        return Err(Error::Forbidden);
    }
    let wide: Vec<_> = name.encode_utf16().collect();
    if wide.len() > 255 || wide.iter().any(|&unit| unit < 32) {
        return Err(Error::Forbidden);
    }
    Ok(wide)
}

const FILE_OPEN: u32 = 1;
const FILE_DIRECTORY_FILE: u32 = 0x01;
const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x20;
const FILE_NON_DIRECTORY_FILE: u32 = 0x40;

// Same native, root-relative open contract as visualizations/files/windows_native.rs.
// Use a single component and never follow a reparse point, even if an ancestor
// acquired reparse data after it was pinned.
fn open_child(
    parent: &File,
    name: &OsStr,
    directory: bool,
    allow_write_share: bool,
) -> Result<File, Error> {
    let mut wide = component_name(name)?;
    let length = (wide.len() * 2) as u16;
    wide.push(0);
    let unicode = UNICODE_STRING {
        Length: length,
        MaximumLength: length + 2,
        Buffer: wide.as_mut_ptr(),
    };
    let attributes = ObjectAttributes {
        length: size_of::<ObjectAttributes>() as u32,
        root_directory: parent.as_raw_handle(),
        name: &unicode,
        attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        security: null(),
        security_qos: null(),
    };
    let mut io_status = IoStatusBlock {
        result: IoStatus {
            pointer: null_mut(),
        },
        information: 0,
    };
    let mut handle = null_mut();
    let flags = FILE_FLAG_OPEN_REPARSE_POINT
        | FILE_SYNCHRONOUS_IO_NONALERT
        | if directory {
            FILE_DIRECTORY_FILE
        } else {
            FILE_NON_DIRECTORY_FILE
        };
    let access_mode = FILE_READ_ATTRIBUTES
        | SYNCHRONIZE
        | if directory {
            FILE_LIST_DIRECTORY
        } else {
            FILE_READ_DATA
        };
    let share = if allow_write_share {
        FILE_SHARE_READ | FILE_SHARE_WRITE
    } else {
        FILE_SHARE_READ
    };
    // SAFETY: each native argument and the live parent handle outlive the synchronous call.
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            access_mode,
            &attributes,
            &mut io_status,
            null(),
            0,
            share,
            FILE_OPEN,
            flags,
            null(),
            0,
        )
    };
    if status < 0 {
        if matches!(
            status,
            STATUS_FILE_IS_A_DIRECTORY | STATUS_NOT_A_DIRECTORY | STATUS_REPARSE_POINT_ENCOUNTERED
        ) {
            return Err(Error::Forbidden);
        }
        // SAFETY: this translates the returned NTSTATUS, not the thread's last Win32 error.
        return Err(io_error(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        )));
    }
    owned(handle).map(File::from)
}

#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root_directory: HANDLE,
    name: *const UNICODE_STRING,
    attributes: u32,
    security: *const c_void,
    security_qos: *const c_void,
}

#[repr(C)]
union IoStatus {
    status: NTSTATUS,
    pointer: *mut c_void,
}

#[repr(C)]
struct IoStatusBlock {
    result: IoStatus,
    information: usize,
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtCreateFile(
        handle: *mut HANDLE,
        access: u32,
        attributes: *const ObjectAttributes,
        io_status: *mut IoStatusBlock,
        allocation: *const i64,
        file_attributes: u32,
        share: u32,
        disposition: u32,
        options: u32,
        ea: *const c_void,
        ea_len: u32,
    ) -> NTSTATUS;
}

fn io_error(error: io::Error) -> Error {
    match error.raw_os_error().map(|code| code as u32) {
        Some(ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) => Error::NotFound,
        Some(
            ERROR_DELETE_PENDING
            | ERROR_SHARING_VIOLATION
            | ERROR_LOCK_VIOLATION
            | ERROR_TRANSACTIONAL_CONFLICT
            | ERROR_CANT_BREAK_TRANSACTIONAL_DEPENDENCY,
        ) => Error::Conflict,
        Some(
            ERROR_ACCESS_DENIED
            | ERROR_DIRECTORY
            | ERROR_INVALID_NAME
            | ERROR_FILENAME_EXCED_RANGE
            | ERROR_REPARSE_POINT_ENCOUNTERED
            | ERROR_WRITE_PROTECT
            | ERROR_INVALID_FUNCTION
            | ERROR_NOT_SUPPORTED
            | 6700..=6899,
        ) => Error::Forbidden,
        _ => Error::Internal,
    }
}

fn as_recheck_error(error: Error) -> Error {
    match error {
        Error::NotFound | Error::TooLarge | Error::InvalidEncoding => Error::Conflict,
        other => other,
    }
}
