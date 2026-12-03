// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Windows has no permission bits. Privacy there is an access list on each file and folder,
//! so these read and set those lists. The only unsafe code in the CLI lives here.

#![allow(unsafe_code)]

use std::{ffi::c_void, io, mem, os::windows::ffi::OsStrExt, path::Path, ptr};
use windows_sys::Win32::{
    Foundation::{CloseHandle, GENERIC_ALL, GENERIC_READ, GENERIC_WRITE, HANDLE, LocalFree},
    Security::{
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_REVISION, AddAccessAllowedAceEx,
        Authorization::{
            ConvertSidToStringSidW, ConvertStringSidToSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
            SetNamedSecurityInfoW,
        },
        CONTAINER_INHERIT_ACE, CreateWellKnownSid, DACL_SECURITY_INFORMATION, EqualSid, GetAce,
        GetLengthSid, GetTokenInformation, INHERIT_ONLY_ACE, InitializeAcl, OBJECT_INHERIT_ACE,
        OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        PSID, SECURITY_MAX_SID_SIZE, TOKEN_QUERY, TOKEN_USER, TokenUser, WELL_KNOWN_SID_TYPE,
        WinBuiltinAdministratorsSid, WinLocalSystemSid,
    },
    Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ALL_ACCESS, FILE_APPEND_DATA, FILE_DELETE_CHILD,
        FILE_READ_DATA, FILE_WRITE_DATA, GetFileInformationByHandle, WRITE_DAC, WRITE_OWNER,
    },
    System::{
        Console::{
            CONSOLE_SCREEN_BUFFER_INFO, GetConsoleScreenBufferInfo, GetStdHandle, STD_ERROR_HANDLE,
        },
        Threading::{GetCurrentProcess, OpenProcessToken},
    },
};

/// Adding, changing or deleting what is inside, or changing who may.
pub const WRITE: u32 = FILE_WRITE_DATA
    | FILE_APPEND_DATA
    | FILE_DELETE_CHILD
    | DELETE
    | WRITE_DAC
    | WRITE_OWNER
    | GENERIC_WRITE
    | GENERIC_ALL;
/// Reading what is inside.
pub const READ: u32 = FILE_READ_DATA | GENERIC_READ | GENERIC_ALL;

const ALLOWED: u8 = 0; // ACCESS_ALLOWED_ACE_TYPE

/// A security identifier, kept in a buffer aligned the way Windows expects.
struct Sid(Vec<u32>);
impl Sid {
    fn ptr(&self) -> PSID {
        self.0.as_ptr().cast_mut().cast()
    }
    /// Copies a SID that Windows owns.
    ///
    /// # Safety
    /// `sid` must point at a valid SID.
    unsafe fn copy(sid: PSID) -> Self {
        let len = unsafe { GetLengthSid(sid) } as usize;
        let mut out = vec![0u32; len.div_ceil(4)];
        unsafe { ptr::copy_nonoverlapping(sid.cast::<u8>(), out.as_mut_ptr().cast::<u8>(), len) };
        Self(out)
    }
    /// The account this process runs as.
    fn me() -> io::Result<Self> {
        let mut token: HANDLE = ptr::null_mut();
        // SAFETY: the pseudo handle needs no closing; `token` is written on success.
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut len = 0u32;
        // SAFETY: a null buffer of length zero only asks for the size.
        unsafe { GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut len) };
        let mut buffer = vec![0u64; (len as usize).div_ceil(8).max(1)];
        // SAFETY: the buffer holds `len` bytes, aligned for TOKEN_USER.
        let ok = unsafe {
            GetTokenInformation(token, TokenUser, buffer.as_mut_ptr().cast(), len, &mut len)
        };
        let error = io::Error::last_os_error();
        // SAFETY: `token` came from OpenProcessToken.
        unsafe { CloseHandle(token) };
        if ok == 0 {
            return Err(error);
        }
        // SAFETY: Windows filled the buffer with a TOKEN_USER whose SID lies inside it.
        Ok(unsafe { Self::copy((*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid) })
    }
    fn well_known(kind: WELL_KNOWN_SID_TYPE) -> io::Result<Self> {
        let mut out = vec![0u32; SECURITY_MAX_SID_SIZE as usize / 4];
        let mut len = SECURITY_MAX_SID_SIZE;
        // SAFETY: the buffer holds the largest possible SID.
        let ok =
            unsafe { CreateWellKnownSid(kind, ptr::null_mut(), out.as_mut_ptr().cast(), &mut len) };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(out))
    }
    fn from_text(text: &str) -> io::Result<Self> {
        let text: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
        let mut sid = ptr::null_mut();
        // SAFETY: text is NUL-terminated. Windows owns the returned SID until LocalFree.
        if unsafe { ConvertStringSidToSidW(text.as_ptr(), &mut sid) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let saved = unsafe { Self::copy(sid) };
        unsafe { LocalFree(sid.cast()) };
        Ok(saved)
    }

    fn len(&self) -> u32 {
        // SAFETY: a Sid always holds a valid SID.
        unsafe { GetLengthSid(self.ptr()) }
    }
    fn is(&self, other: PSID) -> bool {
        // SAFETY: both point at valid SIDs.
        unsafe { EqualSid(self.ptr(), other) != 0 }
    }
    /// Like S-1-5-21-….
    fn text(&self) -> io::Result<String> {
        let mut raw = ptr::null_mut();
        // SAFETY: on success Windows allocates a terminated string we free below.
        if unsafe { ConvertSidToStringSidW(self.ptr(), &mut raw) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut len = 0;
        // SAFETY: the string ends with a zero.
        while unsafe { *raw.add(len) } != 0 {
            len += 1;
        }
        let text = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(raw, len) });
        unsafe { LocalFree(raw.cast()) };
        Ok(text)
    }
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

/// Replaces the access list with one that lets only these accounts in. A folder passes it on
/// to everything later made inside it.
fn grant_only(path: &Path, grants: &[(&Sid, u32)], folder: bool) -> io::Result<()> {
    let flags = if folder {
        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
    } else {
        0
    };
    let size = mem::size_of::<ACL>()
        + grants
            .iter()
            .map(|(sid, _)| mem::size_of::<ACCESS_ALLOWED_ACE>() - 4 + sid.len() as usize)
            .sum::<usize>();
    let mut acl = vec![0u32; size.div_ceil(4)];
    let acl_ptr = acl.as_mut_ptr().cast::<ACL>();
    // SAFETY: the buffer is DWORD aligned and as large as the size given.
    if unsafe { InitializeAcl(acl_ptr, (acl.len() * 4) as u32, ACL_REVISION) } == 0 {
        return Err(io::Error::last_os_error());
    }
    for (sid, mask) in grants {
        // SAFETY: the list was sized for every entry.
        if unsafe { AddAccessAllowedAceEx(acl_ptr, ACL_REVISION, flags, *mask, sid.ptr()) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    let name = wide(path);
    // SAFETY: the name is terminated and the list is valid.
    let error = unsafe {
        SetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            acl_ptr,
            ptr::null(),
        )
    };
    match error {
        0 => Ok(()),
        code => Err(io::Error::from_raw_os_error(code as i32)),
    }
}

/// Lets only you and the system in, and stops it inheriting anything from its parent.
pub fn make_private(path: &Path, folder: bool) -> io::Result<()> {
    let me = Sid::me()?;
    let system = Sid::well_known(WinLocalSystemSid)?;
    grant_only(
        path,
        &[(&me, FILE_ALL_ACCESS), (&system, FILE_ALL_ACCESS)],
        folder,
    )
}

/// Whether anyone but you, the system or administrators holds any of `rights`. Like the
/// permission bits on Unix, administrators can always get in, so they do not count.
pub fn shared(path: &Path, rights: u32) -> io::Result<bool> {
    check_access(path, rights, false)
}

/// Also distrust an unrelated owner, who can change a file's access list.
pub fn untrusted(path: &Path, rights: u32) -> io::Result<bool> {
    check_access(path, rights, true)
}

fn check_access(path: &Path, rights: u32, check_owner: bool) -> io::Result<bool> {
    let mut trusted = vec![
        Sid::me()?,
        Sid::well_known(WinLocalSystemSid)?,
        Sid::well_known(WinBuiltinAdministratorsSid)?,
    ];
    if check_owner {
        // Windows Modules Installer can own operating-system entries on the route.
        trusted.push(Sid::from_text(
            "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
        )?);
    }
    let name = wide(path);
    let mut owner: PSID = ptr::null_mut();
    let mut dacl: *mut ACL = ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();
    // SAFETY: on success `descriptor` owns the memory `dacl` points into, freed below.
    let error = unsafe {
        GetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION
                | if check_owner {
                    OWNER_SECURITY_INFORMATION
                } else {
                    0
                },
            if check_owner {
                &mut owner
            } else {
                ptr::null_mut()
            },
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    if error != 0 {
        return Err(io::Error::from_raw_os_error(error as i32));
    }
    // SAFETY: `dacl` is null or a valid list inside `descriptor`.
    let result = if check_owner && (owner.is_null() || !trusted.iter().any(|sid| sid.is(owner))) {
        Ok(true)
    } else {
        unsafe { anyone_else(dacl, &trusted, rights, check_owner) }
    };
    // SAFETY: `descriptor` came from GetNamedSecurityInfoW.
    unsafe { LocalFree(descriptor) };
    result
}

/// # Safety
/// `dacl` must be null or point at a valid access list.
unsafe fn anyone_else(
    dacl: *const ACL,
    trusted: &[Sid],
    rights: u32,
    strict: bool,
) -> io::Result<bool> {
    if dacl.is_null() {
        // No list at all lets everyone in.
        return Ok(true);
    }
    for index in 0..u32::from(unsafe { (*dacl).AceCount }) {
        let mut ace: *mut c_void = ptr::null_mut();
        if unsafe { GetAce(dacl, index, &mut ace) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let header = unsafe { &*ace.cast::<ACE_HEADER>() };
        // Deny entries only take away. Inherit-only entries apply to children, not to this.
        if u32::from(header.AceFlags) & INHERIT_ONLY_ACE != 0 {
            continue;
        }
        if header.AceType != ALLOWED {
            // Compound, object or callback grants require a different access evaluation.
            if strict && matches!(header.AceType, 0x04 | 0x05 | 0x09 | 0x0b) {
                return Ok(true);
            }
            continue;
        }
        let allowed = ace.cast::<ACCESS_ALLOWED_ACE>();
        if unsafe { (*allowed).Mask } & rights == 0 {
            continue;
        }
        let sid: PSID = unsafe { ptr::addr_of_mut!((*allowed).SidStart) }.cast();
        if !trusted.iter().any(|known| known.is(sid)) {
            return Ok(true);
        }
    }
    Ok(false)
}

#[derive(PartialEq, Eq)]
pub struct FileIdentity {
    volume: u32,
    index: u64,
    pub links: u32,
}

pub fn file_identity(file: &std::fs::File) -> io::Result<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    let mut info = mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // SAFETY: the borrowed File keeps its handle live and the output is fully initialized on success.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle().cast(), info.as_mut_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    Ok(FileIdentity {
        volume: info.dwVolumeSerialNumber,
        index: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        links: info.nNumberOfLinks,
    })
}

/// A command that makes `path` private, for cmd and PowerShell alike.
pub fn repair(path: &Path, folder: bool) -> String {
    let me = Sid::me()
        .and_then(|sid| sid.text())
        .map_or_else(|_| "%USERNAME%".to_owned(), |sid| format!("*{sid}"));
    let inherit = if folder { "(OI)(CI)" } else { "" };
    format!(
        "icacls \"{}\" /inheritance:r /grant:r \"{me}:{inherit}F\" \"*S-1-5-18:{inherit}F\"",
        path.display()
    )
}

/// Columns in the console window behind stderr.
pub fn width() -> Option<usize> {
    // SAFETY: an all-zero CONSOLE_SCREEN_BUFFER_INFO is valid, and Windows fills it on success.
    let mut info: CONSOLE_SCREEN_BUFFER_INFO = unsafe { mem::zeroed() };
    let ok = unsafe { GetConsoleScreenBufferInfo(GetStdHandle(STD_ERROR_HANDLE), &mut info) };
    let columns = i32::from(info.srWindow.Right) - i32::from(info.srWindow.Left) + 1;
    (ok != 0 && columns > 0).then_some(columns as usize)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Security::WinWorldSid;

    #[test]
    fn a_new_private_folder_and_its_files_are_private() {
        let dir = tempfile::tempdir().unwrap();
        make_private(dir.path(), true).unwrap();
        assert!(!shared(dir.path(), WRITE | READ).unwrap());
        let file = dir.path().join("session");
        std::fs::write(&file, "secret").unwrap();
        assert!(!shared(&file, WRITE | READ).unwrap());
    }

    #[test]
    fn a_folder_everyone_can_write_to_is_shared() {
        let dir = tempfile::tempdir().unwrap();
        let me = Sid::me().unwrap();
        let everyone = Sid::well_known(WinWorldSid).unwrap();
        grant_only(
            dir.path(),
            &[(&me, FILE_ALL_ACCESS), (&everyone, FILE_WRITE_DATA)],
            true,
        )
        .unwrap();
        assert!(shared(dir.path(), WRITE).unwrap());
        // Reading alone is not what this asks about.
        assert!(!shared(dir.path(), FILE_READ_DATA).unwrap());
    }

    #[test]
    fn a_file_everyone_can_read_is_shared() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("session");
        std::fs::write(&file, "secret").unwrap();
        let me = Sid::me().unwrap();
        let everyone = Sid::well_known(WinWorldSid).unwrap();
        grant_only(
            &file,
            &[(&me, FILE_ALL_ACCESS), (&everyone, GENERIC_READ)],
            false,
        )
        .unwrap();
        assert!(shared(&file, READ).unwrap());
        make_private(&file, false).unwrap();
        assert!(!shared(&file, READ | WRITE).unwrap());
    }

    #[test]
    fn the_repair_command_names_the_account() {
        let command = repair(Path::new(r"C:\state"), true);
        assert!(command.starts_with(r#"icacls "C:\state" /inheritance:r /grant:r "*S-1-5-"#));
        assert!(command.ends_with(r#":(OI)(CI)F" "*S-1-5-18:(OI)(CI)F""#));
    }
}
