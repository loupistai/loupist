use objc2_app_kit::NSEventModifierFlags;

use super::*;
use crate::app_menu::{
    build_menu, AppMenuContext, MainWindow, MenuLanguage, MenuState, ACTUAL_SIZE,
};

pub fn assert_edit_menu_contract<R: tauri::Runtime>(app: &AppHandle<R>) {
    use tauri::menu::MenuItemKind;

    let command = NSEventModifierFlags::Command;
    let expected = [
        ("undo:", "z", command),
        ("redo:", "z", command | NSEventModifierFlags::Shift),
        ("cut:", "x", command),
        ("copy:", "c", command),
        ("paste:", "v", command),
        ("selectAll:", "a", command),
    ];

    for (language, title, window_title) in [
        (MenuLanguage::En, "Edit", "Window"),
        (MenuLanguage::Ko, "편집", "윈도우"),
    ] {
        for (available, native_modal, modal) in [
            (true, false, false),
            (true, true, false),
            (true, false, true),
            (false, false, false),
        ] {
            let state = MenuState {
                context: AppMenuContext {
                    language,
                    modal,
                    ..AppMenuContext::default()
                },
                window: MainWindow {
                    available,
                    native_modal,
                    ..MainWindow::default()
                },
                zoom: ACTUAL_SIZE,
            };
            build_menu(app, state).unwrap();

            let window = application().windowsMenu().expect("AppKit Window submenu");
            assert_eq!(window.title().to_string(), window_title);

            let MenuItemKind::Submenu(edit) = app.menu().unwrap().get("edit").unwrap() else {
                panic!("Edit must be a submenu");
            };
            assert!(edit.is_enabled().unwrap());
            let items = edit.items().unwrap();
            assert_eq!(items.len(), expected.len() + 1);
            assert!(items
                .iter()
                .all(|item| matches!(item, MenuItemKind::Predefined(_))));

            let native = installed_edit_menu(title).expect("Edit is installed in AppKit");
            // AppKit may add a menu item between our entries. Removing it must
            // preserve all of our standard commands, including the last one.
            unsafe {
                native.insertItemWithTitle_action_keyEquivalent_atIndex(
                    &NSString::from_str("Injected by AppKit"),
                    Some(sel!(startDictation:)),
                    &NSString::new(),
                    1,
                );
            }
            keep_own_edit_items(title);

            let actual = native.itemArray();
            let mut actions = Vec::new();
            for item in actual.to_vec() {
                if item.isSeparatorItem() {
                    assert_eq!(actions.len(), 2);
                    continue;
                }
                let action = item
                    .action()
                    .expect("Every editing item must have a Cocoa action");
                assert!(
                    item.target().is_none(),
                    "Edit actions use the responder chain"
                );
                assert!(item.isEnabled());
                actions.push((
                    action.name().to_str().unwrap(),
                    item.keyEquivalent().to_string(),
                    item.keyEquivalentModifierMask(),
                ));
            }
            assert_eq!(actual.len(), expected.len() + 1);
            assert_eq!(
                actions,
                expected.map(|(action, key, modifiers)| (action, key.to_owned(), modifiers))
            );
        }
    }
}
