//! Ask the Windows shell to select an existing item in its parent folder.
use std::{
    io,
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{self, NonNull},
};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{E_UNEXPECTED, RPC_E_CHANGED_MODE},
        System::Com::{
            CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
            COINIT_DISABLE_OLE1DDE,
        },
        UI::Shell::{
            Common::ITEMIDLIST, ILClone, ILFindLastID, ILRemoveLastID, SHOpenFolderAndSelectItems,
            SHParseDisplayName,
        },
    },
};

/// Owns a Shell-allocated absolute item ID list.
struct ShellId(NonNull<ITEMIDLIST>);

impl ShellId {
    fn owned(raw: *mut ITEMIDLIST) -> windows::core::Result<Self> {
        NonNull::new(raw)
            .map(Self)
            .ok_or_else(|| E_UNEXPECTED.into())
    }

    fn ptr(&self) -> *const ITEMIDLIST {
        self.0.as_ptr()
    }
}

impl Drop for ShellId {
    fn drop(&mut self) {
        // SAFETY: this object owns one Shell task allocation.
        unsafe { CoTaskMemFree(Some(self.ptr().cast())) }
    }
}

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
    // SAFETY: COM is thread-local. A caller already using a different
    // apartment keeps its own initialization.
    let initialized =
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    if initialized != RPC_E_CHANGED_MODE {
        initialized.ok().map_err(io::Error::other)?;
    }
    let result = open_and_select(&name);
    if initialized.is_ok() {
        unsafe { CoUninitialize() };
    }
    result
}

fn open_and_select(name: &[u16]) -> io::Result<()> {
    // SAFETY: COM is initialized and the path is NUL-terminated. `SHOpenFolderAndSelectItems`
    // avoids IShellWindows UI-automation polling and handles foregrounding/selection natively.
    unsafe {
        let mut raw = ptr::null_mut();
        SHParseDisplayName(PCWSTR(name.as_ptr()), None, &mut raw, 0, None)?;
        let item = ShellId::owned(raw)?;
        let parent = ShellId::owned(ILClone(item.ptr()))?;
        if ILRemoveLastID(Some(parent.0.as_ptr())).as_bool() {
            let child = ILFindLastID(item.ptr());
            SHOpenFolderAndSelectItems(parent.ptr(), Some(&[child]), 0).map_err(io::Error::other)
        } else {
            SHOpenFolderAndSelectItems(item.ptr(), None, 0).map_err(io::Error::other)
        }
    }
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
