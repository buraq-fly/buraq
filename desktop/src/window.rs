// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! How big the window opens. Sizes are logical pixels, the inner area below the title bar, so the
//! page has the same room on Windows, macOS and Linux at any display scale. The first launch
//! opens at the size the design is made for, shrunk to fit a small screen; later launches bring
//! back the size the person left it at. The window always opens centred on its screen.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalSize, Manager, WebviewWindow};

/// Wide enough for the ticket with its stub beside it, short enough for a 1366x768 laptop.
const DESIGN: (f64, f64) = (1120.0, 700.0);
/// The narrowest layout still has room for every control.
const SMALLEST: (f64, f64) = (380.0, 560.0);
/// A first window never covers more of the screen than this.
const SHARE: f64 = 0.9;

#[derive(Serialize, Deserialize)]
struct Saved {
    width: f64,
    height: f64,
}

fn file(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("window.json"))
}

/// Sizes and centres the main window before it is first shown.
pub fn place(window: &WebviewWindow) {
    let app = window.app_handle();
    let saved = file(app)
        .and_then(|path| std::fs::read(path).ok())
        .and_then(|bytes| serde_json::from_slice::<Saved>(&bytes).ok());
    let (mut width, mut height) = saved.map_or(DESIGN, |s| (s.width, s.height));
    if let Ok(Some(monitor)) = window
        .current_monitor()
        .or_else(|_| window.primary_monitor())
    {
        let scale = monitor.scale_factor();
        let area = monitor.work_area().size.to_logical::<f64>(scale);
        width = width.min(area.width * SHARE);
        height = height.min(area.height * SHARE);
    }
    let size = LogicalSize::new(width.max(SMALLEST.0), height.max(SMALLEST.1));
    let _ = window.set_size(size);
    let _ = window.center();
}

/// Remembers the size the window was left at, for the next launch.
pub fn remember(window: &tauri::Window) {
    if window.is_maximized().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) else {
        return;
    };
    let size = size.to_logical::<f64>(scale);
    if size.width < SMALLEST.0 || size.height < SMALLEST.1 {
        return;
    }
    let Some(path) = file(window.app_handle()) else {
        return;
    };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let saved = Saved {
        width: size.width.round(),
        height: size.height.round(),
    };
    if let Ok(bytes) = serde_json::to_vec(&saved) {
        let _ = std::fs::write(path, bytes);
    }
}
