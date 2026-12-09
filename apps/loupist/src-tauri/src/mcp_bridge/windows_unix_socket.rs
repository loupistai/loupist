//! Winsock AF_UNIX transport. Tokio registers the owned Winsock stream handles
//! with its Windows readiness driver; accept omits the unused peer address.
use std::{
    fs::{File, OpenOptions},
    io,
    mem::size_of,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, AsRawSocket, FromRawSocket, OwnedSocket},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::OnceLock,
};
use tokio::{io::Interest, net::TcpStream};
use windows_sys::Win32::{
    Networking::WinSock::*, Security::*, Storage::FileSystem::*,
    System::SystemServices::IO_REPARSE_TAG_AF_UNIX,
};

fn socket_error() -> io::Error {
    io::Error::from_raw_os_error(unsafe { WSAGetLastError() })
}

fn new_socket() -> io::Result<OwnedSocket> {
    static START: OnceLock<i32> = OnceLock::new();
    let result = *START.get_or_init(|| unsafe { WSAStartup(0x202, &mut WSADATA::default()) });
    if result != 0 {
        return Err(io::Error::from_raw_os_error(result));
    }
    let raw = unsafe {
        WSASocketW(
            AF_UNIX.into(),
            SOCK_STREAM,
            0,
            null(),
            0,
            WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT,
        )
    };
    owned(raw)
}

fn owned(raw: SOCKET) -> io::Result<OwnedSocket> {
    if raw == INVALID_SOCKET {
        return Err(socket_error());
    }
    Ok(unsafe { OwnedSocket::from_raw_socket(raw as _) })
}

fn address(path: &Path) -> io::Result<SOCKADDR_UN> {
    let text = path
        .to_str()
        .ok_or_else(|| io::Error::other("AF_UNIX path must be UTF-8"))?;
    if text.len() > 107 || text.contains('\0') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "AF_UNIX path must fit in 107 UTF-8 bytes and contain no NUL",
        ));
    }
    let mut addr = SOCKADDR_UN {
        sun_family: AF_UNIX,
        ..Default::default()
    };
    for (dst, src) in addr.sun_path.iter_mut().zip(text.bytes()) {
        *dst = src as i8;
    }
    Ok(addr)
}

struct PrivateDir(PathBuf);
impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0.join("m.sock"));
        let _ = std::fs::remove_dir(&self.0);
    }
}

pub(crate) struct Listener {
    socket: TcpStream,
    pub(crate) path: PathBuf,
    _dir: PrivateDir,
}

fn asynchronous(socket: OwnedSocket) -> io::Result<TcpStream> {
    let stream = std::net::TcpStream::from(socket);
    stream.set_nonblocking(true)?;
    TcpStream::from_std(stream)
}

impl Listener {
    pub(crate) fn bind() -> io::Result<Self> {
        use crate::fs::windows::{
            open_child_no_reparse, open_parent_directories_no_reparse, security_descriptor,
        };
        let user = crate::broker::current_user_sid_string()?;
        let dir = std::env::temp_dir().join(format!(
            "lm{}",
            &uuid::Uuid::new_v4().simple().to_string()[..16]
        ));
        let path = dir.join("m.sock");
        let addr = address(&path)?;
        let parents = open_parent_directories_no_reparse(&dir)?;
        let descriptor = security_descriptor(&format!("D:P(A;OICI;FA;;;{user})"))?;
        let guard = unsafe {
            open_child_no_reparse(
                parents
                    .last()
                    .ok_or_else(|| io::Error::other("missing temp parent"))?,
                dir.file_name().unwrap(),
                FILE_TRAVERSE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                2,
                1,
                Some(&descriptor),
            )
        }?;
        let dir = PrivateDir(dir);
        let socket = new_socket()?;
        let raw = socket.as_raw_socket() as SOCKET;
        if unsafe {
            bind(
                raw,
                (&addr as *const SOCKADDR_UN).cast(),
                size_of::<SOCKADDR_UN>() as i32,
            )
        } != 0
        {
            return Err(socket_error());
        }
        set_acl(
            &open_socket_node(&path)?,
            &format!("D:P(A;;FA;;;{user})"),
            false,
        )?;
        if unsafe { listen(raw, 32) } != 0 {
            return Err(socket_error());
        }
        drop(guard);
        Ok(Self {
            socket: asynchronous(socket)?,
            path,
            _dir: dir,
        })
    }

    pub(super) async fn accept(&self) -> io::Result<TcpStream> {
        let socket = self
            .socket
            .async_io(Interest::READABLE, || {
                owned(unsafe {
                    accept(
                        self.socket.as_raw_socket() as SOCKET,
                        null_mut(),
                        null_mut(),
                    )
                })
            })
            .await?;
        asynchronous(socket)
    }
}

// A Windows Unix socket is itself a reparse point. Open the node, never
// its target, and accept only the kernel AF_UNIX tag on a single-link file.
fn open_socket_node(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .access_mode(READ_CONTROL | WRITE_DAC | WRITE_OWNER | FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .open(path)?;
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileAttributeTagInfo,
            (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    if info.ReparseTag != IO_REPARSE_TAG_AF_UNIX || crate::fs::windows::number_of_links(&file)? != 1
    {
        return Err(io::Error::other("expected a single-link AF_UNIX socket"));
    }
    Ok(file)
}

// Set only this pinned object. The security descriptor owns the protected
// DACL and, for the writable AppContainer endpoint, the Low mandatory label.
fn set_acl(file: &File, sddl: &str, label: bool) -> io::Result<()> {
    let mut sd = crate::fs::windows::security_descriptor(sddl)?;
    let mut flags = DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;
    if label {
        flags |= LABEL_SECURITY_INFORMATION;
    }
    if unsafe { SetKernelObjectSecurity(file.as_raw_handle(), flags, sd.as_mut_ptr().cast()) } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(crate) fn grant(path: &Path, user: &str, package: &str) -> io::Result<()> {
    use crate::fs::windows::{
        open_directory_no_reparse_with_access, open_parent_directories_no_reparse,
    };
    let _guards = open_parent_directories_no_reparse(path)?;
    let parent = open_directory_no_reparse_with_access(
        path.parent()
            .ok_or_else(|| io::Error::other("missing socket parent"))?,
        READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
    )?;
    let node = open_socket_node(path)?;
    set_acl(
        &node,
        &format!("D:P(A;;FA;;;{user})(A;;GRGW;;;{package})S:(ML;;NW;;;LW)"),
        true,
    )?;
    set_acl(
        &parent,
        &format!("D:P(A;;FA;;;{user})(A;;GRGX;;;{package})"),
        false,
    )
}

#[cfg(test)]
pub(crate) fn connect(path: &Path) -> io::Result<std::net::TcpStream> {
    let addr = address(path)?;
    let socket = new_socket()?;
    if unsafe {
        windows_sys::Win32::Networking::WinSock::connect(
            socket.as_raw_socket() as SOCKET,
            (&addr as *const SOCKADDR_UN).cast(),
            size_of::<SOCKADDR_UN>() as i32,
        )
    } != 0
    {
        return Err(socket_error());
    }
    Ok(socket.into())
}

#[test]
fn path_limit_counts_utf8_bytes() {
    assert!(address(Path::new(&"a".repeat(107))).is_ok());
    assert!(address(Path::new(&"é".repeat(54))).is_err());
}
