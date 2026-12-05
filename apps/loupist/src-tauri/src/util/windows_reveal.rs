//! File Explorer parses /select itself, including the quotes around the path.
use std::{
    ffi::OsString,
    io,
    os::windows::{ffi::OsStrExt, process::CommandExt},
    path::Path,
    process::Command,
};

fn selection(path: &Path) -> io::Result<OsString> {
    if !path.is_absolute() || path.as_os_str().encode_wide().any(|c| c == 0 || c == 34) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected an absolute file path",
        ));
    }
    let mut argument = OsString::from("/select,\"");
    argument.push(path);
    argument.push("\"");
    Ok(argument)
}

pub(crate) fn reveal(path: &Path) -> io::Result<()> {
    let argument = selection(path)?;
    let explorer = Path::new(&super::windows_system_root()?).join("explorer.exe");
    Command::new(explorer).raw_arg(argument).spawn().map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explorer_select_accepts_spaces_commas_and_unicode_in_the_selected_path() {
        let path = Path::new(r"\\?\C:\작업 폴더\a, b.xlsx");
        assert_eq!(
            selection(path).unwrap(),
            r#"/select,"\\?\C:\작업 폴더\a, b.xlsx""#
        );
        assert!(selection(Path::new(r#"C:\x"y"#)).is_err());
        assert!(selection(Path::new("file.xlsx")).is_err());
    }
}
