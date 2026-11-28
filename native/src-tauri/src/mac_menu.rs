//! The Mac's menu bar dims what can't act, as `AppKit` does. Tauri's menus
//! turn `AppKit`'s checking off, so the app turns it back on: the system's
//! own items (Close Window, Minimize, Zoom, Copy and the rest) check
//! themselves against the window in front, and the app's answer for its own
//! (`menu::available`) from what that window shows, asked as a menu opens or
//! its shortcut is pressed.

use std::sync::{
    OnceLock,
    atomic::{AtomicBool, AtomicPtr, Ordering},
};

use objc2::{
    Message, ffi,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Bool, Imp, Sel},
    sel,
};
use objc2_foundation::NSString;
use objc2_web_kit::WKWebView;
use tauri::{AppHandle, Runtime, WebviewWindow};

use crate::menu::{Front, available};

/// The app, for what TOM is doing.
static APP: OnceLock<Box<dyn Fn() -> bool + Send + Sync>> = OnceLock::new();
/// The main window's webview, kept for the app's life, as the window is.
static MAIN: AtomicPtr<WKWebView> = AtomicPtr::new(std::ptr::null_mut());
/// Whether the main window's page shows a search (`mac_page.js`).
static SEARCH: AtomicBool = AtomicBool::new(false);
/// Whether the main window's page shows the TOM head (`mac_page.js`).
static TOM_HEAD: AtomicBool = AtomicBool::new(false);

/// The method added, as the runtime calls it.
type Validate = unsafe extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> Bool;

/// Answers for the app's own items and turns the checking on. On the main
/// thread, once the menu bar is in place.
pub fn install(app: &AppHandle) {
    let app = app.clone();
    let _ = APP.set(Box::new(move || crate::tom::shows(&app)));
    let Some(class) = AnyClass::get(c"MudaMenuItem") else {
        log::warn!("the menu bar's items are not where the app looks");
        return;
    };
    let types = if cfg!(target_arch = "aarch64") {
        c"B@:@"
    } else {
        c"c@:@"
    };
    // SAFETY: the method's types are what `validate` takes and gives.
    unsafe {
        let imp = std::mem::transmute::<Validate, Imp>(validate);
        ffi::class_addMethod(
            std::ptr::from_ref(class).cast_mut(),
            sel!(validateMenuItem:),
            imp,
            types.as_ptr(),
        );
    }
    autoenable();
}

/// Turns the checking on in every menu of the menu bar, each time one is
/// added (the TOM menu). On the main thread.
pub fn autoenable() {
    // SAFETY: AppKit's own objects, on the main thread.
    unsafe {
        let ns_app: Retained<AnyObject> =
            objc2::msg_send![objc2::class!(NSApplication), sharedApplication];
        let bar: Option<Retained<AnyObject>> = objc2::msg_send![&*ns_app, mainMenu];
        if let Some(bar) = bar {
            autoenable_in(&bar);
        }
    }
}

unsafe fn autoenable_in(menu: &AnyObject) {
    // SAFETY: an NSMenu, on the main thread.
    unsafe {
        let () = objc2::msg_send![menu, setAutoenablesItems: true];
        let count: isize = objc2::msg_send![menu, numberOfItems];
        for index in 0..count {
            let item: Retained<AnyObject> = objc2::msg_send![menu, itemAtIndex: index];
            let submenu: Option<Retained<AnyObject>> = objc2::msg_send![&*item, submenu];
            if let Some(submenu) = submenu {
                autoenable_in(&submenu);
            }
        }
    }
}

/// Keeps the main window's webview, to tell it from the big screen's.
pub fn remember_main<R: Runtime>(window: &WebviewWindow<R>) {
    // SAFETY: on the Mac the platform webview is the window's WKWebView, on
    // the main thread, where `with_webview` runs; the one reference kept is
    // never given back, as the main window is never closed.
    let kept = window.with_webview(|webview| unsafe {
        let webview: &WKWebView = &*webview.inner().cast();
        MAIN.store(Retained::into_raw(webview.retain()), Ordering::Relaxed);
    });
    if let Err(err) = kept {
        log::warn!("could not reach the webview: {err}");
    }
}

/// Whether the main window's page shows a search and the TOM head; neither
/// until it says so.
pub fn set_page(search: bool, tom_head: bool) {
    SEARCH.store(search, Ordering::Relaxed);
    TOM_HEAD.store(tom_head, Ordering::Relaxed);
}

/// An item's answer: the app's own by what the window in front shows,
/// anything else as it stands.
unsafe extern "C-unwind" fn validate(item: &AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> Bool {
    // SAFETY: an NSMenuItem, which AppKit asks on the main thread.
    let (title, enabled) = unsafe {
        let title: Retained<NSString> = objc2::msg_send![item, title];
        let enabled: bool = objc2::msg_send![item, isEnabled];
        (title.to_string(), enabled)
    };
    // SAFETY: as above.
    Bool::new(available(&title, &unsafe { front() }).unwrap_or(enabled))
}

/// What the window in front shows, and the main window's page.
unsafe fn front() -> Front {
    // SAFETY: AppKit's and WebKit's own objects, on the main thread; the main
    // webview is kept for the app's life.
    unsafe {
        let ns_app: Retained<AnyObject> =
            objc2::msg_send![objc2::class!(NSApplication), sharedApplication];
        let key: Option<Retained<AnyObject>> = objc2::msg_send![&*ns_app, keyWindow];
        let webview = key.and_then(|key| {
            let view: Option<Retained<AnyObject>> = objc2::msg_send![&*key, contentView];
            view.and_then(|view| webview_in(view))
        });
        let main = MAIN.load(Ordering::Relaxed).as_ref();
        let in_main = webview
            .as_deref()
            .is_some_and(|webview| main.is_some_and(|main| std::ptr::eq(webview, main)));
        Front {
            page: webview.is_some(),
            main: in_main,
            back: webview
                .as_deref()
                .is_some_and(|webview| webview.canGoBack()),
            forward: webview
                .as_deref()
                .is_some_and(|webview| webview.canGoForward()),
            zoom: webview.as_deref().map_or(1.0, |webview| webview.pageZoom()),
            search: SEARCH.load(Ordering::Relaxed),
            tom: APP.get().is_some_and(|shows| shows()),
            console: TOM_HEAD.load(Ordering::Relaxed),
            sheet: main.is_some_and(|main| {
                let window: Option<Retained<AnyObject>> = objc2::msg_send![main, window];
                window.is_some_and(|window| {
                    let sheet: Option<Retained<AnyObject>> =
                        objc2::msg_send![&*window, attachedSheet];
                    sheet.is_some()
                })
            }),
        }
    }
}

/// The webview in a window's view, or under it.
unsafe fn webview_in(view: Retained<AnyObject>) -> Option<Retained<WKWebView>> {
    let view = match view.downcast::<WKWebView>() {
        Ok(webview) => return Some(webview),
        Err(view) => view,
    };
    // SAFETY: an NSView, on the main thread.
    unsafe {
        let subviews: Retained<AnyObject> = objc2::msg_send![&*view, subviews];
        let count: usize = objc2::msg_send![&*subviews, count];
        (0..count).find_map(|index| {
            let subview: Retained<AnyObject> = objc2::msg_send![&*subviews, objectAtIndex: index];
            webview_in(subview)
        })
    }
}
