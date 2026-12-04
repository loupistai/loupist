//! AppKit menu construction requires the process's main thread.

#[cfg(all(target_os = "macos", debug_assertions))]
fn main() {
    const NAME: &str = "app_menu::macos_edit_menu";
    let mut args = std::env::args().skip(1);
    let (mut list, mut exact, mut ignored_only) = (false, false, false);
    let (mut include, mut skip) = (Vec::new(), Vec::new());
    // Cargo runs this harness on the main thread. Honor the libtest catalog and
    // filters used by the Rust check runner so the contract belongs to one shard.
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--list" => list = true,
            "--exact" => exact = true,
            "--ignored" => ignored_only = true,
            "--skip" => skip.push(args.next().expect("--skip needs a test filter")),
            "--format" | "--color" | "--test-threads" => {
                args.next();
            }
            _ if !arg.starts_with('-') => include.push(arg),
            _ => {}
        }
    }
    let matches = |filter: &str| {
        if exact {
            NAME == filter
        } else {
            NAME.contains(filter)
        }
    };
    if ignored_only
        || skip.iter().map(String::as_str).any(matches)
        || (!include.is_empty() && !include.iter().map(String::as_str).any(matches))
    {
        return;
    }
    if list {
        println!("{NAME}: test");
        return;
    }
    let app = tauri::test::mock_builder()
        .enable_macos_default_menu(false)
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    loupist_desktop::assert_edit_menu_contract(app.handle());
    println!("test {NAME} ... ok");
}

#[cfg(not(all(target_os = "macos", debug_assertions)))]
fn main() {}
