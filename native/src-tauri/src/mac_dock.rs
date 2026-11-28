//! On the Mac, closing the main window (its close button, or Cmd+W) leaves
//! the app running in the Dock, as a Mac app does: the window hides rather
//! than closes, so it comes back as it was, on its page. Clicking the Dock
//! icon brings it back, as do the app's menu commands for it
//! (`menu.rs`). Quit ends the app; the big screen window closes for good,
//! as any other window does.

use tauri::{AppHandle, Manager, RunEvent, Runtime, WebviewWindow, WindowEvent};

use crate::shell;

/// Hides the main window when it is closed.
pub fn hide_on_close<R: Runtime>(window: &WebviewWindow<R>) {
    let hidden = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            if let Err(err) = hidden.hide() {
                log::warn!("could not hide the window: {err}");
            }
        }
    });
}

/// While a question waits on the main window: a window closed to the Dock is
/// back on screen behind every other, so its sheet is there when the
/// organizer comes to the app, and the Dock icon bounces until the app comes
/// forward or the returned guard is dropped, which stops it. Nothing takes
/// the front, or the keyboard, from the app in front.
pub fn ask_without_activating<R: Runtime>(app: &AppHandle<R>) -> Asking<R> {
    shell::show_main_window(app);
    let window = app.get_webview_window(shell::MAIN_WINDOW);
    let (sent, request) = std::sync::mpsc::channel();
    let asked = app.run_on_main_thread(move || {
        // SAFETY: AppKit's application and the main window's own NSWindow,
        // on the main thread.
        let id: isize = unsafe {
            if let Some(window) = window.filter(|window| !window.is_visible().unwrap_or(true))
                && let Ok(ns_window) = window.ns_window()
            {
                let ns_window: &objc2::runtime::AnyObject = &*ns_window.cast();
                let none: Option<&objc2::runtime::AnyObject> = None;
                let () = objc2::msg_send![ns_window, orderBack: none];
            }
            let ns_app: objc2::rc::Retained<objc2::runtime::AnyObject> =
                objc2::msg_send![objc2::class!(NSApplication), sharedApplication];
            // NSCriticalRequest: it bounces until the app comes forward.
            objc2::msg_send![&*ns_app, requestUserAttention: 0_usize]
        };
        let _ = sent.send(id);
    });
    if let Err(err) = asked {
        log::debug!("could not bounce the Dock icon: {err}");
    }
    Asking {
        app: app.clone(),
        request: request.recv().ok(),
    }
}

/// A Dock bounce under way, stopped when dropped.
pub struct Asking<R: Runtime> {
    app: AppHandle<R>,
    request: Option<isize>,
}

impl<R: Runtime> Drop for Asking<R> {
    fn drop(&mut self) {
        let Some(id) = self.request else {
            return;
        };
        let cancelled = self.app.run_on_main_thread(move || {
            // SAFETY: AppKit's application, on the main thread, with the id
            // its request gave.
            unsafe {
                let ns_app: objc2::rc::Retained<objc2::runtime::AnyObject> =
                    objc2::msg_send![objc2::class!(NSApplication), sharedApplication];
                let () = objc2::msg_send![&*ns_app, cancelUserAttentionRequest: id];
            }
        });
        if let Err(err) = cancelled {
            log::debug!("could not stop the Dock icon: {err}");
        }
    }
}

/// Brings the main window back when the Dock icon is clicked while it is
/// hidden, even with the big screen still showing.
pub fn on_run_event<R: Runtime>(app: &AppHandle<R>, event: &RunEvent) {
    if let RunEvent::Reopen { .. } = event {
        shell::reveal_main_window(app);
    }
}
