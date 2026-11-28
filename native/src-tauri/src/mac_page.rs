//! The Mac app's side of the site's pages (`mac_page.js`). The main window
//! stays unseen until the page has drawn real content (`page_shown`), so a
//! launch never shows a blank window, the page's colour before its own, or a
//! skeleton; a page that never says so shows after a while anyway
//! (`shell.rs`). A right click gets the system's text menu in a field or on
//! text selected before it, and no menu on a link or elsewhere, never
//! `WebKit`'s browser items.
//! Edit > Find (`menu.rs`) goes to the page's own search, and dims where the
//! page shows none (`page_find`), and a two-finger swipe goes back and
//! forward. Signing out drops what the Mac kept for the account, so the next
//! person on a shared Mac starts clean. The page's address, kept as the site
//! moves (`page_address`), is where the next launch opens: after signing out,
//! the site's home.

/// The page script, on the site's pages only.
#[cfg(any(target_os = "macos", test))]
fn script_for(site: &str) -> String {
    format!(
        "(() => {{ if (location.hostname !== '{site}') return; \
         ({})((command, args) => window.__TAURI_INTERNALS__.invoke(command, args).catch(() => {{}})); }})();",
        include_str!("mac_page.js").trim_end()
    )
}

#[cfg(target_os = "macos")]
pub fn script() -> String {
    script_for(crate::shell::SITE_HOST)
}

/// Puts the window on screen but fully transparent, so `WebKit` draws the
/// page as in a shown window: a hidden one runs no frames and paints nothing,
/// so the page could never say it had drawn. Clicks go through it to what is
/// behind until it is seen. On the main thread, before the window is first
/// shown.
#[cfg(target_os = "macos")]
pub fn show_unseen<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    set_seen(window, false);
    if let Err(err) = window.show() {
        log::warn!("could not show the window: {err}");
    }
}

/// Makes the window seen, from any thread, as a window coming up is: in
/// front of the app's others and taking the keyboard, but in front of other
/// apps only if this one still is. One brought forward meanwhile keeps the
/// front.
#[cfg(target_os = "macos")]
pub fn reveal<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let seen = window.clone();
    let revealed = window.run_on_main_thread(move || set_seen(&seen, true));
    if let Err(err) = revealed {
        log::warn!("could not show the window: {err}");
    }
}

/// Makes the window unseen and let clicks through, or seen and in front of
/// the app's other windows. On the main thread.
#[cfg(target_os = "macos")]
fn set_seen<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>, seen: bool) {
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    // SAFETY: the window's own NSWindow, on the main thread.
    unsafe {
        let ns_window: &objc2::runtime::AnyObject = &*ns_window.cast();
        let () = objc2::msg_send![ns_window, setAlphaValue: if seen { 1.0_f64 } else { 0.0 }];
        let () = objc2::msg_send![ns_window, setIgnoresMouseEvents: !seen];
        if seen {
            let none: Option<&objc2::runtime::AnyObject> = None;
            let () = objc2::msg_send![ns_window, makeKeyAndOrderFront: none];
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
    use super::script_for;

    #[test]
    fn runs_on_the_sites_pages_only() {
        let script = script_for("events.ciphermaniac.com");
        assert!(
            script.starts_with(
                "(() => { if (location.hostname !== 'events.ciphermaniac.com') return;"
            )
        );
        assert!(script.contains("invoke('page_shown')"));
        assert!(script.contains("'contextmenu'"));
        assert!(
            script.contains("addEventListener('mousedown', () => (selected = "),
            "a right click's menu goes by what was selected before it, not the word it selects"
        );
        assert!(script.contains("(selected && !target?.closest('a[href]'))"));
        assert!(script.contains("invoke('page_address', { url: address })"));
        assert!(script.contains("=== '/api/auth/logout'"));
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
