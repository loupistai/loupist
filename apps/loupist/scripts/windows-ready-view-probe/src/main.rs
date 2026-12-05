use std::{env, path::Path, process::ExitCode};

mod windows_reveal;

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let Some(file) = args.next().filter(|_| args.next().is_none()) else {
        println!("invalid-fixture-argument");
        return ExitCode::from(2);
    };
    match windows_reveal::reveal(Path::new(&file)) {
        Ok(()) => {
            println!("reveal=ok");
            ExitCode::SUCCESS
        }
        Err(error) => {
            let hresult = error
                .get_ref()
                .and_then(|source| source.downcast_ref::<windows::core::Error>())
                .map(|source| format!("0x{:08X}", source.code().0 as u32));
            println!(
                "reveal=error kind={:?} raw_os_error={:?} hresult={:?}",
                error.kind(),
                error.raw_os_error(),
                hresult
            );
            ExitCode::FAILURE
        }
    }
}
