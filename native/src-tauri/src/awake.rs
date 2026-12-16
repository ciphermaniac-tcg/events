//! Keeps following TOM's file on time while the app is behind TOM: macOS
//! naps an app nobody is looking at, which stretches its timers.

/// Holds napping off from now until the app quits; the Mac may still sleep.
pub fn hold() {
    #[cfg(target_os = "macos")]
    {
        use objc2::{msg_send, rc::Retained, runtime::AnyObject};
        /// `NSActivityUserInitiatedAllowingIdleSystemSleep`.
        const OPTIONS: u64 = 0x00FF_FFFF & !(1 << 20);
        static HELD: std::sync::Once = std::sync::Once::new();
        HELD.call_once(|| {
            // SAFETY: `NSProcessInfo` may be asked from any thread; the activity is never ended, so it is leaked once.
            unsafe {
                let info: Retained<AnyObject> =
                    msg_send![objc2::class!(NSProcessInfo), processInfo];
                let reason = objc2_foundation::NSString::from_str("Following TOM's file");
                let activity: Retained<AnyObject> =
                    msg_send![&*info, beginActivityWithOptions: OPTIONS, reason: &*reason];
                let _ = Retained::into_raw(activity);
            }
        });
    }
}
