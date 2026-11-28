//! The Mac app's side of the site's pages (`mac_page.js`). The main window
//! stays unseen until the page has drawn real content (`page_shown`), so a
//! launch never shows a blank window, the page's colour before its own, or a
//! skeleton; a page that never says so shows after a while anyway
//! (`shell.rs`). A right click gets the system's text menu in a field or on
//! text selected before it, and no menu on a link or elsewhere, never
//! `WebKit`'s browser items.
//! Edit > Find (`menu.rs`) goes to the page's own search, and dims where the
//! page shows none (`page_find`), and a two-finger swipe goes back and
//! forward. The page's address, kept as
//! the site moves (`page_address`), is where the next launch opens.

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
/// so the page could never say it had drawn. On the main thread, before the
/// window is first shown.
#[cfg(target_os = "macos")]
pub fn show_unseen<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    set_alpha(window, 0.0);
    if let Err(err) = window.show() {
        log::warn!("could not show the window: {err}");
    }
}

/// Makes the window seen and brings it forward, as showing it would, from
/// any thread: shown unseen this early in the launch, the app was never
/// brought forward.
#[cfg(target_os = "macos")]
pub fn reveal<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    let seen = window.clone();
    let revealed = window.run_on_main_thread(move || {
        set_alpha(&seen, 1.0);
        if let Err(err) = seen.set_focus() {
            log::warn!("could not bring the window forward: {err}");
        }
    });
    if let Err(err) = revealed {
        log::warn!("could not show the window: {err}");
    }
}

#[cfg(target_os = "macos")]
fn set_alpha<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>, alpha: f64) {
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    // SAFETY: the window's own NSWindow, on the main thread.
    unsafe {
        let ns_window: &objc2::runtime::AnyObject = &*ns_window.cast();
        let () = objc2::msg_send![ns_window, setAlphaValue: alpha];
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

/// Whether the main window's page shows a search, for Edit > Find.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn page_find(has: bool) {
    crate::mac_menu::set_search(has);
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
        assert!(
            script.contains("invoke('page_find', { has: (searching = has) })"),
            "Find dims on a page with no search"
        );
    }
}
