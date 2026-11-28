//! The Mac app's side of the site's pages (`mac_page.js`). The main window
//! stays unseen until the page has drawn real content (`page_shown`), so a
//! launch never shows a blank window, the page's colour before its own, or a
//! skeleton; a page that never says so shows after a while anyway
//! (`shell.rs`). A right click gets the system's text menu in a text field
//! or on the selection under it, and no menu on a link or elsewhere; the
//! menu that shows has none of `WebKit`'s own items (`trim_menus`).
//! Edit > Find (`menu.rs`) goes to the page's own search, and dims where the
//! page shows none (`page_find`), and a two-finger swipe goes back and
//! forward. Signing out drops what the Mac kept for the account, so the next
//! person on a shared Mac starts clean. The page's address, kept as the site
//! moves (`page_address`), is where the next launch opens: after signing out,
//! the site's home.

/// The page script, on the site's pages only: the main window's, or the big
/// screen's, which takes the right click alone.
#[cfg(any(target_os = "macos", test))]
fn script_for(site: &str, screen: bool) -> String {
    format!(
        "(() => {{ if (location.hostname !== '{site}') return; \
         ({})((command, args) => window.__TAURI_INTERNALS__.invoke(command, args).catch(() => {{}}), {screen}); }})();",
        include_str!("mac_page.js").trim_end()
    )
}

#[cfg(target_os = "macos")]
pub fn script() -> String {
    script_for(crate::shell::SITE_HOST, false)
}

#[cfg(target_os = "macos")]
pub fn screen_script() -> String {
    script_for(crate::shell::SITE_HOST, true)
}

/// Puts the window on screen but fully transparent, so `WebKit` draws the
/// page as in a shown window: a hidden one runs no frames and paints nothing,
/// so the page could never say it had drawn. Clicks go through it, and it
/// takes no keys, until it is seen. On the main thread, before the window is
/// first shown.
#[cfg(target_os = "macos")]
pub fn show_unseen<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    set_seen(window, false);
}

/// Makes the window seen, from any thread, as a window coming up is: in
/// front of the app's others and taking the keyboard, but in front of other
/// apps only if this one still is. One brought forward meanwhile keeps the
/// front, and a window closed while unseen stays closed.
#[cfg(target_os = "macos")]
pub fn reveal<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let seen = window.clone();
    let revealed = window.run_on_main_thread(move || set_seen(&seen, true));
    if let Err(err) = revealed {
        log::warn!("could not show the window: {err}");
    }
}

/// Puts the window on screen unseen, letting clicks through and taking no
/// keys, or makes it seen and the app's window in front. On the main thread.
#[cfg(target_os = "macos")]
fn set_seen<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>, seen: bool) {
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    // Unseen, it can't become the key window, even as the app comes forward.
    if let Err(err) = window.set_focusable(seen) {
        log::warn!("could not set whether the window takes keys: {err}");
    }
    // SAFETY: the window's own NSWindow, on the main thread.
    unsafe {
        let ns_window: &objc2::runtime::AnyObject = &*ns_window.cast();
        let none: Option<&objc2::runtime::AnyObject> = None;
        let () = objc2::msg_send![ns_window, setAlphaValue: if seen { 1.0_f64 } else { 0.0 }];
        let () = objc2::msg_send![ns_window, setIgnoresMouseEvents: !seen];
        let on_screen: bool = objc2::msg_send![ns_window, isVisible];
        match (seen, on_screen) {
            (false, _) => objc2::msg_send![ns_window, orderFront: none],
            (true, true) => objc2::msg_send![ns_window, makeKeyAndOrderFront: none],
            (true, false) => (),
        }
    }
}

/// The window's webview takes the trackpad's two-finger swipe back and
/// forward, as Safari does; `WebKit` leaves it off, and Tauri has no setting.
#[cfg(target_os = "macos")]
pub fn swipe_back_and_forward<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    // SAFETY: on the Mac the platform webview is the window's WKWebView, on
    // the main thread, where `with_webview` runs.
    let set = window.with_webview(|webview| unsafe {
        let webview: &objc2_web_kit::WKWebView = &*webview.inner().cast();
        webview.setAllowsBackForwardNavigationGestures(true);
    });
    if let Err(err) = set {
        log::warn!("could not reach the webview: {err}");
    }
}

/// Takes `WebKit`'s own items out of each menu the webview opens, so the text
/// menu a selection or a field gets is the system's (Look Up, Copy, Paste,
/// spelling), never Reload, Copy Link with Highlight, Download Linked File
/// and the rest. Once for the webview's class, which both windows share.
#[cfg(target_os = "macos")]
pub fn trim_menus<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    // SAFETY: on the Mac the platform webview is the window's WKWebView, on
    // the main thread, where `with_webview` runs; the method added takes and
    // gives what `will_open_menu` does, and calls the one it stands in front of.
    let hooked = window.with_webview(|webview| unsafe {
        let view: &objc2::runtime::AnyObject = &*webview.inner().cast();
        let class = view.class();
        let selector = objc2::sel!(willOpenMenu:withEvent:);
        if MENU_FIRST.get().is_some() {
            return;
        }
        let Some(first) = class
            .superclass()
            .and_then(|superclass| superclass.instance_method(selector))
            .map(objc2::runtime::Method::implementation)
        else {
            return;
        };
        let _ = MENU_FIRST.set(first);
        objc2::ffi::class_addMethod(
            std::ptr::from_ref(class).cast_mut(),
            selector,
            std::mem::transmute::<WillOpenMenu, objc2::runtime::Imp>(will_open_menu),
            c"v@:@@".as_ptr(),
        );
    });
    if let Err(err) = hooked {
        log::warn!("could not reach the webview: {err}");
    }
}

/// `willOpenMenu:withEvent:`, as the runtime calls it.
#[cfg(target_os = "macos")]
type WillOpenMenu = unsafe extern "C-unwind" fn(
    &objc2::runtime::AnyObject,
    objc2::runtime::Sel,
    &objc2::runtime::AnyObject,
    *mut objc2::runtime::AnyObject,
);

/// `WebKit`'s own `willOpenMenu:withEvent:`, which the app's calls after.
#[cfg(target_os = "macos")]
static MENU_FIRST: std::sync::OnceLock<objc2::runtime::Imp> = std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
unsafe extern "C-unwind" fn will_open_menu(
    view: &objc2::runtime::AnyObject,
    selector: objc2::runtime::Sel,
    menu: &objc2::runtime::AnyObject,
    event: *mut objc2::runtime::AnyObject,
) {
    // SAFETY: the NSMenu WebKit is about to open, on the main thread, then
    // WebKit's own method with what it was given.
    unsafe {
        remove_browser_items(menu);
        tidy_separators(menu);
        if let Some(first) = MENU_FIRST.get() {
            let first = std::mem::transmute::<objc2::runtime::Imp, WillOpenMenu>(*first);
            first(view, selector, menu, event);
        }
    }
}

/// The menu's item at `index`.
#[cfg(target_os = "macos")]
unsafe fn menu_item(
    menu: &objc2::runtime::AnyObject,
    index: isize,
) -> objc2::rc::Retained<objc2::runtime::AnyObject> {
    // SAFETY: an NSMenu, on the main thread, with an index within it.
    unsafe { objc2::msg_send![menu, itemAtIndex: index] }
}

#[cfg(target_os = "macos")]
unsafe fn remove_browser_items(menu: &objc2::runtime::AnyObject) {
    use objc2::{msg_send, rc::Retained};
    use objc2_foundation::NSString;
    // SAFETY: an NSMenu and its NSMenuItems, on the main thread.
    unsafe {
        let count: isize = msg_send![menu, numberOfItems];
        for index in (0..count).rev() {
            let item = menu_item(menu, index);
            let identifier: Option<Retained<NSString>> = msg_send![&*item, identifier];
            let title: Retained<NSString> = msg_send![&*item, title];
            let identifier = identifier.map_or_else(String::new, |id| id.to_string());
            if webkits_own(&identifier, &title.to_string()) {
                let () = msg_send![menu, removeItemAtIndex: index];
            }
        }
    }
}

/// Separators left at an end, or with nothing between them, go too.
#[cfg(target_os = "macos")]
unsafe fn tidy_separators(menu: &objc2::runtime::AnyObject) {
    use objc2::msg_send;
    // SAFETY: an NSMenu and its NSMenuItems, on the main thread.
    unsafe {
        let mut index: isize = 0;
        let mut after_item = false;
        loop {
            let count: isize = msg_send![menu, numberOfItems];
            if index >= count {
                break;
            }
            let separator: bool = msg_send![&*menu_item(menu, index), isSeparatorItem];
            if separator && (!after_item || index == count - 1) {
                let () = msg_send![menu, removeItemAtIndex: index];
                continue;
            }
            after_item = !separator;
            index += 1;
        }
    }
}

/// Whether a menu item is one of `WebKit`'s browser items rather than the
/// system's text menu: by its identifier, or for one with none, its title.
#[cfg(any(target_os = "macos", test))]
fn webkits_own(identifier: &str, title: &str) -> bool {
    const BROWSER: &[&str] = &[
        "Reload",
        "GoBack",
        "GoForward",
        "InspectElement",
        "OpenLink",
        "OpenImage",
        "OpenFrame",
        "OpenMedia",
        "Download",
        "CopyLink",
        "CopyImage",
        "CopyMedia",
        "Highlight",
        "FullScreen",
        "MediaControls",
    ];
    (identifier.starts_with("WKMenuItemIdentifier")
        || identifier.starts_with("_WKMenuItemIdentifier"))
        && BROWSER.iter().any(|name| identifier.contains(name))
        || title.contains("with Highlight")
        || title.contains("to Highlight")
}

/// The page has drawn real content.
#[cfg(target_os = "macos")]
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri hands a command its arguments by value"
)]
pub fn page_shown<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    crate::shell::show_main_window(&app);
}

/// The account signed out, or was deleted: the app forgets the page to
/// reopen, closes the big screen, and opens the site's home afresh in the
/// main window, with no page left to go back to, nor anything kept in memory
/// of the account's pages.
#[cfg(target_os = "macos")]
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri hands a command its arguments by value"
)]
pub fn page_signed_out<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    use tauri::Manager;
    if let Some(screen) = app.get_webview_window(crate::big_screen::SCREEN_WINDOW)
        && let Err(err) = screen.close()
    {
        log::warn!("could not close the big screen: {err}");
    }
    let Some(home) = crate::shell::home_url(&app) else {
        return;
    };
    crate::last_page::remember(&app, &home);
    FORGET_HISTORY.store(true, std::sync::atomic::Ordering::Relaxed);
    if let Some(main) = app.get_webview_window(crate::shell::MAIN_WINDOW)
        && let Err(err) = main.navigate(home)
    {
        log::warn!("could not open the site's home: {err}");
    }
}

/// Whether the main window's next page to load forgets the pages before it.
#[cfg(target_os = "macos")]
static FORGET_HISTORY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Once the home opened after signing out has loaded, the pages before it
/// go from the main window's history, so Back and a swipe have nothing of
/// the account's to go back to, and so do the scroll positions kept for
/// them, which the page the account left wrote again as it went. `WebKit` offers this only as its own call,
/// which the app makes only where the webview answers to it.
#[cfg(target_os = "macos")]
pub fn page_loaded<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    if !FORGET_HISTORY.swap(false, std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    // The page the account left wrote its scroll position as it went.
    if let Err(err) = webview.eval("sessionStorage.removeItem('cm:scroll-positions')") {
        log::warn!("could not drop the kept scroll positions: {err}");
    }
    // SAFETY: on the Mac the platform webview is a WKWebView, on the main
    // thread, where `with_webview` runs; the call is made only if its list
    // answers to it.
    let forgot = webview.with_webview(|webview| unsafe {
        let webview: &objc2_web_kit::WKWebView = &*webview.inner().cast();
        let list: objc2::rc::Retained<objc2::runtime::AnyObject> =
            objc2::msg_send![webview, backForwardList];
        let forget = objc2::sel!(_removeAllItems);
        let answers: bool = objc2::msg_send![&*list, respondsToSelector: forget];
        if answers {
            let () = objc2::msg_send![&*list, _removeAllItems];
        }
    });
    if let Err(err) = forgot {
        log::warn!("could not reach the webview: {err}");
    }
}

/// Whether the main window's page shows a search, for Edit > Find, and the
/// TOM head, for TOM > Write results to .tdf.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn page_find(has: bool, tom: bool) {
    crate::mac_menu::set_page(has, tom);
}

/// The page the site moved to without loading, kept to open again
/// (`last_page.rs`, which keeps pages of the site only).
#[cfg(target_os = "macos")]
#[tauri::command]
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri hands a command its arguments by value"
)]
pub fn page_address<R: tauri::Runtime>(app: tauri::AppHandle<R>, url: String) {
    if let Ok(url) = tauri::Url::parse(&url) {
        crate::last_page::remember(&app, &url);
    }
}

#[cfg(test)]
mod tests {
    use super::{script_for, webkits_own};

    #[test]
    fn takes_webkits_browser_items_out_and_keeps_the_text_menu() {
        assert!(webkits_own("WKMenuItemIdentifierReload", "Reload"));
        assert!(webkits_own(
            "WKMenuItemIdentifierDownloadLinkedFile",
            "Download Linked File"
        ));
        assert!(webkits_own(
            "WKMenuItemIdentifierCopyLinkWithHighlight",
            "Copy Link with Highlight"
        ));
        assert!(webkits_own("", "Copy Link with Highlight"));
        assert!(!webkits_own("WKMenuItemIdentifierCopy", "Copy"));
        assert!(!webkits_own(
            "WKMenuItemIdentifierLookUp",
            "Look Up “2 live”"
        ));
        assert!(!webkits_own("WKMenuItemIdentifierShareMenu", "Share…"));
        assert!(!webkits_own("", "Spelling and Grammar"));
    }

    #[test]
    fn runs_on_the_sites_pages_only() {
        let script = script_for("events.ciphermaniac.com", false);
        assert!(script.ends_with(".catch(() => {}), false); })();"));
        assert!(
            script_for("events.ciphermaniac.com", true).ends_with(".catch(() => {}), true); })();"),
            "the big screen's takes the right click alone"
        );
        assert!(script.contains("if (screen) return;"));
        assert!(
            script.starts_with(
                "(() => { if (location.hostname !== 'events.ciphermaniac.com') return;"
            )
        );
        assert!(script.contains("invoke('page_shown')"));
        assert!(script.contains("'contextmenu'"));
        assert!(
            script.contains("pressedOnSelection = rects.some("),
            "a right click's menu goes by whether it landed on the selection, not the word it selects"
        );
        assert!(script.contains("(onSelection && !target?.closest('a[href]'))"));
        assert!(script.contains("invoke('page_address', { url: address })"));
        assert!(script.contains("path === '/api/auth/logout'"));
        assert!(script.contains("invoke('page_signed_out')"));
        assert!(
            script.contains("if (event.persisted) {"),
            "a page back from the cache tells its search again"
        );
        assert!(
            script.contains("invoke('page_find', JSON.parse((told = JSON.stringify(page))))"),
            "Find dims on a page with no search"
        );
    }
}
