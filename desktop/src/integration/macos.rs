// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Finder: "Send with Buraq" in the right-click menu (under Quick Actions or Services), and
//! Buraq in "Open With" for any file or folder. Both are declared in Info.plist
//! (packaging/macos/Info.plist), so they need no signing, no sandbox and nothing installed in
//! the person's Library. Opening files arrives as Tauri's Opened event; the right-click item
//! arrives here, through a small service provider registered with the app.

#![allow(unsafe_code)]

use super::Status;
use crate::state::Arrival;
use objc2::{
    MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained, runtime::NSObject,
};
use objc2_app_kit::{
    NSApplication, NSPasteboard, NSPasteboardTypeFileURL, NSUpdateDynamicServices,
};
use objc2_foundation::NSString;
use std::{path::PathBuf, sync::OnceLock};
use tauri::AppHandle;

static APP: OnceLock<AppHandle> = OnceLock::new();

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and the class adds no instance data.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "BuraqServiceProvider"]
    struct ServiceProvider;

    impl ServiceProvider {
        /// Named by NSMessage in Info.plist. Finder puts the chosen items on the pasteboard.
        #[unsafe(method(sendFiles:userData:error:))]
        fn send_files(
            &self,
            pasteboard: &NSPasteboard,
            _user_data: Option<&NSString>,
            _error: *mut *mut NSString,
        ) {
            let paths = file_paths(pasteboard);
            if let (false, Some(app)) = (paths.is_empty(), APP.get()) {
                crate::launch::deliver(app, vec![Arrival::Send { paths }]);
            }
        }
    }
);

impl ServiceProvider {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(());
        // SAFETY: plain NSObject initialisation.
        unsafe { msg_send![super(this), init] }
    }
}

/// The files and folders Finder put on the pasteboard, one per pasteboard item.
fn file_paths(pasteboard: &NSPasteboard) -> Vec<PathBuf> {
    let Some(items) = pasteboard.pasteboardItems() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            // SAFETY: a constant string exported by AppKit.
            let kind = unsafe { NSPasteboardTypeFileURL };
            let url = item.stringForType(kind)?.to_string();
            tauri::Url::parse(&url).ok()?.to_file_path().ok()
        })
        .collect()
}

/// Registers the provider. Runs once at launch, on the main thread.
pub fn register(app: &AppHandle) {
    if APP.set(app.clone()).is_err() {
        return;
    }
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let provider = ServiceProvider::new(mtm);
    // SAFETY: the provider answers the one message Info.plist names, with the signature AppKit
    // calls it with, and it is never freed (below), so AppKit never sees a dangling provider.
    unsafe { NSApplication::sharedApplication(mtm).setServicesProvider(Some(&provider)) };
    // The app keeps answering for as long as it runs.
    std::mem::forget(provider);
    // Lets Finder know about the service without waiting for the next login.
    NSUpdateDynamicServices();
}

pub fn install() -> anyhow::Result<()> {
    Ok(())
}

pub fn remove() -> anyhow::Result<()> {
    Ok(())
}

pub fn status(_enabled: bool) -> Status {
    Status {
        switchable: false,
        enabled: true,
        places: vec![
            "Finder: right-click, then Quick Actions or Services".to_owned(),
            "Open With".to_owned(),
            "dropping onto Buraq in the Dock".to_owned(),
        ],
        upgrade: false,
        note: Some(
            "Turn it off in System Settings, Keyboard, Keyboard Shortcuts, Services.".to_owned(),
        ),
    }
}
