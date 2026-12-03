// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Keeps the computer from sleeping while a transfer runs, so a large send left overnight
//! actually finishes. The screen may still turn off; only system sleep is held off. It starts
//! with the first transfer and lets go when the last one ends.

use std::sync::Mutex;

#[derive(Default)]
pub struct Awake(Mutex<Option<Hold>>);

impl Awake {
    pub fn new() -> Self {
        Self(Mutex::new(None))
    }
    /// Called whenever transfers start or end.
    pub fn set(&self, busy: bool) {
        let mut hold = self.0.lock().expect("awake");
        match (busy, hold.is_some()) {
            (true, false) => *hold = Hold::start(),
            (false, true) => *hold = None,
            _ => {}
        }
    }
}

/// What holds sleep off; dropping it lets the computer sleep again.
#[cfg(unix)]
pub struct Hold(std::process::Child);

#[cfg(unix)]
impl Hold {
    pub fn start() -> Option<Self> {
        use std::process::{Command, Stdio};
        #[cfg(target_os = "macos")]
        let mut command = {
            // -i: no idle sleep. -w: ends by itself if Buraq ever exits without cleaning up.
            let mut command = Command::new("/usr/bin/caffeinate");
            command.args(["-i", "-w", &std::process::id().to_string()]);
            command
        };
        #[cfg(not(target_os = "macos"))]
        let mut command = {
            let mut command = Command::new("systemd-inhibit");
            command.args([
                "--what=sleep:idle",
                "--who=Buraq",
                "--why=Sending or receiving files",
                "--mode=block",
                "cat",
            ]);
            command
        };
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()
            .map(Self)
    }
}

#[cfg(unix)]
impl Drop for Hold {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Windows ties the request to a thread, so one thread holds it until told to stop.
#[cfg(windows)]
pub struct Hold(Option<std::sync::mpsc::Sender<()>>);

#[cfg(windows)]
impl Hold {
    pub fn start() -> Option<Self> {
        let (stop, stopped) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            use windows_sys::Win32::System::Power::{
                ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SetThreadExecutionState,
            };
            // SAFETY: plain flags; the call only affects this thread's request.
            #[allow(unsafe_code)]
            unsafe {
                SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
            };
            let _ = stopped.recv();
            // SAFETY: as above; this clears the request.
            #[allow(unsafe_code)]
            unsafe {
                SetThreadExecutionState(ES_CONTINUOUS)
            };
        });
        Some(Self(Some(stop)))
    }
}

#[cfg(windows)]
impl Drop for Hold {
    fn drop(&mut self) {
        // Closing the channel wakes the thread, which lets sleep happen again.
        self.0.take();
    }
}
