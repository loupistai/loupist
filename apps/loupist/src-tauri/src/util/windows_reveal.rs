//! Ask the Windows shell to select an existing item in its parent folder.
use std::{
    io,
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr::{self, NonNull},
    time::{Duration, Instant},
};
use windows::{
    core::{w, Interface, PCWSTR},
    Win32::{
        Foundation::{E_UNEXPECTED, HWND, RPC_E_CHANGED_MODE},
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IDispatch,
            IServiceProvider, CLSCTX_LOCAL_SERVER, COINIT_APARTMENTTHREADED,
            COINIT_DISABLE_OLE1DDE,
        },
        UI::Shell::{
            Common::ITEMIDLIST, IFolderView2, ILClone, ILFindLastID, ILIsEqual, ILRemoveLastID,
            IPersistFolder2, IShellBrowser, IShellView, IShellWindows, SHParseDisplayName,
            SID_STopLevelBrowser, ShellExecuteExW, ShellWindows, SEE_MASK_FLAG_NO_UI,
            SEE_MASK_IDLIST, SHELLEXECUTEINFOW, SVSI_DESELECTOTHERS, SVSI_ENSUREVISIBLE,
            SVSI_FOCUSED, SVSI_SELECT,
        },
        UI::WindowsAndMessaging::{
            GetAncestor, GetForegroundWindow, IsWindowVisible, GA_ROOT, SW_SHOWNORMAL,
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
    // SAFETY: COM is initialized and the path is NUL-terminated. The child
    // points into the live absolute item and the parent owns an independent copy.
    unsafe {
        let mut raw = ptr::null_mut();
        SHParseDisplayName(PCWSTR(name.as_ptr()), None, &mut raw, 0, None)?;
        let item = ShellId::owned(raw)?;
        let parent = ShellId::owned(ILClone(item.ptr()))?;
        if !ILRemoveLastID(Some(parent.0.as_ptr())).as_bool() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "item has no shell parent",
            ));
        }
        let child = ILFindLastID(item.ptr());
        let windows: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_LOCAL_SERVER)?;
        let mut previous = select_in_foreground(&windows, &parent, child)?;
        if previous.is_none() {
            // Opening a folder can activate an older window even when another
            // window already shows it. Reuse the ready foreground view first.
            let mut open = SHELLEXECUTEINFOW {
                cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                fMask: SEE_MASK_IDLIST | SEE_MASK_FLAG_NO_UI,
                lpVerb: w!("open"),
                lpIDList: parent.0.as_ptr().cast(),
                nShow: SW_SHOWNORMAL.0,
                ..Default::default()
            };
            ShellExecuteExW(&mut open)?;
        }
        // Explorer can discard its initial selection while populating the
        // view. Confirm the same visible view across two distinct observations.
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            let selected = select_in_foreground(&windows, &parent, child)?;
            if selected.is_some() && selected == previous {
                return Ok(());
            }
            previous = selected;
        }
        Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Explorer did not select the item",
        ))
    }
}

fn select_in_foreground(
    windows: &IShellWindows,
    parent: &ShellId,
    child: *const ITEMIDLIST,
) -> windows::core::Result<Option<HWND>> {
    // Explorer may replace a shell window between enumeration and inspection.
    unsafe {
        for index in 0..windows.Count()? {
            if let Ok(window) = windows.Item(&index.into()) {
                if let Ok(Some(hwnd)) = select_in_parent(&window, parent, child) {
                    return Ok(Some(hwnd));
                }
            }
        }
    }
    Ok(None)
}

fn select_in_parent(
    window: &IDispatch,
    parent: &ShellId,
    child: *const ITEMIDLIST,
) -> windows::core::Result<Option<HWND>> {
    // SAFETY: the caller retains the child PIDL for this call. An unrelated
    // shell view is skipped before we inspect or change its selection.
    unsafe {
        let site: IServiceProvider = window.cast()?;
        let browser: IShellBrowser = site.QueryService(&SID_STopLevelBrowser)?;
        let view: IShellView = browser.QueryActiveShellView()?;
        let hwnd = view.GetWindow()?;
        if !IsWindowVisible(hwnd).as_bool() || GetAncestor(hwnd, GA_ROOT) != GetForegroundWindow() {
            return Ok(None);
        }
        let folder: IFolderView2 = view.cast()?;
        let location: IPersistFolder2 = folder.GetFolder()?;
        let current = ShellId::owned(location.GetCurFolder()?)?;
        if !ILIsEqual(current.ptr(), parent.ptr()).as_bool() {
            return Ok(None);
        }
        let selected = SVSI_SELECT.0 as u32;
        if folder.GetSelectionState(child)? & selected == 0 {
            let flags =
                SVSI_SELECT.0 | SVSI_DESELECTOTHERS.0 | SVSI_ENSUREVISIBLE.0 | SVSI_FOCUSED.0;
            view.SelectItem(child, flags as u32)?;
        }
        Ok((folder.GetSelectionState(child)? & selected != 0).then_some(hwnd))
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
