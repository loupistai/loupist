//! Ask the Windows shell to select an existing item in its parent folder.
use std::{io, os::windows::ffi::OsStrExt, path::Path, ptr};
use windows_sys::Win32::{
    Foundation::{E_UNEXPECTED, RPC_E_CHANGED_MODE},
    System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
        COINIT_DISABLE_OLE1DDE,
    },
    UI::Shell::{SHOpenFolderAndSelectItems, SHParseDisplayName},
};

fn shell_path(path: &Path) -> io::Result<Vec<u16>> {
    let mut wide: Vec<u16> = dunce::simplified(path).as_os_str().encode_wide().collect();
    if !path.is_absolute() || wide.iter().any(|c| matches!(*c, 0 | 34)) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected an absolute file path",
        ));
    }
    wide.push(0);
    Ok(wide)
}

pub(crate) fn reveal(path: &Path) -> io::Result<()> {
    let name = shell_path(path)?;
    // SAFETY: COM is thread-local. A caller already in a different apartment
    // can use its existing initialization and must not uninitialize it here.
    let initialized = unsafe {
        CoInitializeEx(
            ptr::null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        )
    };
    if initialized != RPC_E_CHANGED_MODE {
        windows::core::HRESULT(initialized)
            .ok()
            .map_err(io::Error::other)?;
    }

    let mut item = ptr::null_mut();
    // SAFETY: the UTF-16 name is terminated and live through parsing. With
    // zero children the shell selects the fully qualified item itself.
    let status = unsafe {
        let parsed = SHParseDisplayName(
            name.as_ptr(),
            ptr::null_mut(),
            &mut item,
            0,
            ptr::null_mut(),
        );
        let selected = if parsed < 0 {
            parsed
        } else if item.is_null() {
            E_UNEXPECTED
        } else {
            SHOpenFolderAndSelectItems(item, 0, ptr::null(), 0)
        };
        CoTaskMemFree(item.cast());
        if initialized >= 0 {
            CoUninitialize();
        }
        selected
    };
    windows::core::HRESULT(status)
        .ok()
        .map_err(io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_selection_keeps_the_exact_unicode_filename_and_ordinary_drive_path() {
        let path = Path::new(r"\\?\C:\작업 폴더\a, b.xlsx");
        let expected: Vec<u16> = r"C:\작업 폴더\a, b.xlsx"
            .encode_utf16()
            .chain([0])
            .collect();
        assert_eq!(shell_path(path).unwrap(), expected);
        assert!(shell_path(Path::new(r#"C:\x"y"#)).is_err());
        assert!(shell_path(Path::new("file.xlsx")).is_err());
    }
}
