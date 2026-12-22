// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! How much of this computer a transfer may use, sized from its processor threads and memory,
//! so an old laptop stays quiet and responsive while a large workstation goes full speed.
//! Worked out once per process. The web app follows the same rules in `app/src/lib/host.ts`.

use buraq_protocol::{FIRST_SEGMENT_FRAMES, FRAME_BYTES};
use std::sync::OnceLock;

const GIB: u64 = 1024 * 1024 * 1024;

/// What a transfer may use on this computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    /// Threads for the transfer runtime, which mostly waits on the network.
    pub runtime_threads: usize,
    /// Pieces downloaded at the same time while receiving.
    pub receive_lanes: usize,
    /// Frames decrypted at the same time while receiving: the part that works the processor.
    pub decrypt_slots: usize,
    /// Upload pieces up to this size are held in memory; larger ones go through a temporary file.
    pub in_memory_segment_max: u64,
}

/// The budget for this computer.
pub fn budget() -> Budget {
    static BUDGET: OnceLock<Budget> = OnceLock::new();
    *BUDGET.get_or_init(|| {
        let threads = std::thread::available_parallelism().map_or(2, usize::from);
        plan(threads, memory())
    })
}

/// The sizing rules. Unknown memory counts as 8 GiB.
fn plan(threads: usize, memory: Option<u64>) -> Budget {
    let memory = memory.unwrap_or(8 * GIB);
    let small = threads <= 2 || memory < 4 * GIB;
    let large = threads >= 8 && memory >= 16 * GIB;
    Budget {
        runtime_threads: (threads / 2).clamp(2, 4),
        receive_lanes: if small {
            3
        } else if large {
            6
        } else {
            4
        },
        decrypt_slots: (threads / 2).clamp(1, if large { 4 } else { 2 }),
        in_memory_segment_max: if large {
            32 * FRAME_BYTES
        } else {
            FIRST_SEGMENT_FRAMES * FRAME_BYTES
        },
    }
}

/// Installed memory in bytes, when the system says.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn memory() -> Option<u64> {
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    let line = info.lines().find(|line| line.starts_with("MemTotal:"))?;
    let kib: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kib * 1024)
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn memory() -> Option<u64> {
    let mut bytes: u64 = 0;
    let mut len = std::mem::size_of::<u64>();
    // SAFETY: the name is a valid C string and the output buffer is a u64 of the stated length.
    let status = unsafe {
        libc::sysctlbyname(
            c"hw.memsize".as_ptr(),
            (&raw mut bytes).cast(),
            &raw mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    (status == 0 && bytes > 0).then_some(bytes)
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn memory() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    // SAFETY: MEMORYSTATUSEX is plain data; dwLength is set as the call requires.
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    // SAFETY: the pointer is to a live, correctly sized MEMORYSTATUSEX.
    let ok = unsafe { GlobalMemoryStatusEx(&raw mut status) };
    (ok != 0 && status.ullTotalPhys > 0).then_some(status.ullTotalPhys)
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "android",
    target_os = "macos",
    windows
)))]
fn memory() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_computers_get_a_light_budget() {
        let old = plan(2, Some(4 * GIB));
        assert_eq!(old.runtime_threads, 2);
        assert_eq!(old.receive_lanes, 3);
        assert_eq!(old.decrypt_slots, 1);
        assert_eq!(
            old.in_memory_segment_max,
            FIRST_SEGMENT_FRAMES * FRAME_BYTES
        );
        assert_eq!(plan(16, Some(2 * GIB)).receive_lanes, 3);
    }

    #[test]
    fn a_dual_core_laptop_with_hyperthreading_stays_moderate() {
        let laptop = plan(4, Some(16 * GIB));
        assert_eq!(laptop.runtime_threads, 2);
        assert_eq!(laptop.receive_lanes, 4);
        assert_eq!(laptop.decrypt_slots, 2);
        assert_eq!(
            laptop.in_memory_segment_max,
            FIRST_SEGMENT_FRAMES * FRAME_BYTES
        );
    }

    #[test]
    fn large_computers_go_full_speed() {
        let big = plan(16, Some(32 * GIB));
        assert_eq!(big.runtime_threads, 4);
        assert_eq!(big.receive_lanes, 6);
        assert_eq!(big.decrypt_slots, 4);
        assert_eq!(big.in_memory_segment_max, 32 * FRAME_BYTES);
        // Many threads but little memory stays medium.
        assert_eq!(plan(8, Some(8 * GIB)).receive_lanes, 4);
        assert_eq!(plan(8, None).decrypt_slots, 2);
    }

    #[test]
    fn this_computer_reports_something_sane() {
        let here = budget();
        assert!(here.runtime_threads >= 2 && here.decrypt_slots >= 1);
        #[cfg(any(
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            windows
        ))]
        assert!(memory().is_some_and(|bytes| bytes >= 256 * 1024 * 1024));
    }
}
