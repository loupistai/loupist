use std::cell::OnceCell;

use objc2::{
    define_class, msg_send, rc::Retained, runtime::AnyObject, sel, DefinedClass, MainThreadMarker,
    MainThreadOnly,
};
use objc2_app_kit::{NSApplication, NSMenu};
use objc2_foundation::{NSNotification, NSNotificationCenter, NSObject, NSString, NSUserDefaults};
use tauri::{AppHandle, WebviewWindow};

#[cfg(debug_assertions)]
mod contract;
#[cfg(debug_assertions)]
pub use contract::assert_edit_menu_contract;

/// AppKit adds items of its own to an app's menus: Enter Full Screen to the
/// View menu, and Start Dictation… and Emoji & Symbols to the Edit menu.
/// They are titled in the bundle's development language whatever the
/// interface language, and the menu table already has its own Full Screen.
/// Called before the event loop starts, so AppKit reads them at launch.
pub(crate) fn disable_automatic_menu_items() {
    let defaults = NSUserDefaults::standardUserDefaults();
    defaults.setBool_forKey(false, &NSString::from_str("NSFullScreenMenuItemEverywhere"));
    for key in [
        "NSDisabledDictationMenuItem",
        "NSDisabledCharacterPaletteMenuItem",
    ] {
        defaults.setBool_forKey(true, &NSString::from_str(key));
    }
}

/// AppKit can insert AutoFill and other system items when the main menu is
/// installed. Preserve the native editing actions regardless of insertion order.
pub(super) fn keep_own_edit_items(title: &str) {
    let Some(submenu) = installed_edit_menu(title) else {
        return;
    };
    trim_edit_menu(&submenu);
}

fn installed_edit_menu(title: &str) -> Option<Retained<NSMenu>> {
    application()
        .mainMenu()?
        .itemWithTitle(&NSString::from_str(title))?
        .submenu()
}

fn trim_edit_menu(menu: &NSMenu) {
    // Keep the separator immediately following Redo along with the native selectors.
    let mut after_redo = false;
    for item in menu.itemArray().to_vec() {
        match item.action().map(|selector| selector.name().to_bytes()) {
            Some(b"redo:") => after_redo = true,
            Some(b"undo:" | b"cut:" | b"copy:" | b"paste:" | b"selectAll:") => {
                after_redo = false;
            }
            _ if after_redo && item.isSeparatorItem() => after_redo = false,
            _ => menu.removeItem(&item),
        }
    }
}

fn application() -> Retained<NSApplication> {
    NSApplication::sharedApplication(MainThreadMarker::new().expect("AppKit menu on main thread"))
}

pub(super) fn native_modal(window: &WebviewWindow) -> bool {
    let Ok(window) = window.ns_window() else {
        return false;
    };
    // Tauri owns this NSWindow. We read its attached sheet on the main thread.
    let window = unsafe { &*window.cast::<AnyObject>() };
    unsafe {
        let modal: Option<Retained<AnyObject>> = msg_send![&*application(), modalWindow];
        let sheet: Option<Retained<AnyObject>> = msg_send![window, attachedSheet];
        modal.is_some() || sheet.is_some()
    }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = AppHandle]
    struct MenuWindowObserver;

    impl MenuWindowObserver {
        #[unsafe(method(menuWindowChanged:))]
        fn window_changed(&self, _: &NSNotification) {
            // Read AppKit on the next event-loop turn, after it updates the sheet
            // or modal window that posted the notification.
            let app = self.ivars().clone();
            tauri::async_runtime::spawn(async move {
                let handle = app.clone();
                if let Err(error) = app.run_on_main_thread(move || {
                    super::update_window(&handle, false, |_| {});
                }) {
                    eprintln!("Loupist menu could not refresh the native window: {error}");
                }
            });
        }
    }
);

thread_local! {
    // NotificationCenter keeps the selector observer weakly. It lives with NSApplication.
    static OBSERVER: OnceCell<Retained<MenuWindowObserver>> = const { OnceCell::new() };
}

pub(super) fn observe_window_changes(app: &AppHandle) {
    let mtm = MainThreadMarker::new().expect("native menu setup on main thread");
    OBSERVER.with(|slot| {
        slot.get_or_init(|| {
            let observer = mtm.alloc::<MenuWindowObserver>().set_ivars(app.clone());
            let observer: Retained<MenuWindowObserver> =
                unsafe { msg_send![super(observer), init] };
            let center = NSNotificationCenter::defaultCenter();
            for name in [
                "NSApplicationDidBecomeActiveNotification",
                "NSWindowDidBecomeKeyNotification",
                "NSWindowDidResignKeyNotification",
                "NSWindowWillBeginSheetNotification",
                "NSWindowDidEndSheetNotification",
                "NSWindowDidMiniaturizeNotification",
                "NSWindowDidDeminiaturizeNotification",
                "NSWindowDidEnterFullScreenNotification",
                "NSWindowDidExitFullScreenNotification",
            ] {
                // AppKit delivers these notifications to this main-thread observer.
                unsafe {
                    center.addObserver_selector_name_object(
                        &observer,
                        sel!(menuWindowChanged:),
                        Some(&NSString::from_str(name)),
                        None,
                    );
                }
            }
            observer
        });
    });
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub(crate) async fn e2e_native_menu_snapshot(
    app: AppHandle,
    webview: tauri::Webview,
) -> Result<serde_json::Value, super::CommandError> {
    use super::CommandError;

    if webview.label() != "main" {
        return Err(CommandError::invalid(
            "Native menu snapshot belongs to the main webview",
        ));
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = send.send(menu_snapshot());
    })
    .map_err(|error| CommandError::internal(error.to_string()))?;
    receive
        .await
        .map_err(|error| CommandError::internal(error.to_string()))
}

#[cfg(feature = "e2e")]
fn menu_snapshot() -> serde_json::Value {
    // The actual AppKit tree also includes any items AppKit inserted itself.
    fn items(menu: &NSMenu) -> Vec<serde_json::Value> {
        menu.itemArray()
            .to_vec()
            .into_iter()
            .filter(|item| !item.isSeparatorItem())
            .map(|item| {
                serde_json::json!({
                    "title": item.title().to_string(),
                    "enabled": item.isEnabled(),
                    "action": item.action().map(|selector| selector.name().to_string_lossy()),
                    "items": item.submenu().as_deref().map(items),
                })
            })
            .collect()
    }

    serde_json::json!(application()
        .mainMenu()
        .as_deref()
        .map(items)
        .unwrap_or_default())
}
