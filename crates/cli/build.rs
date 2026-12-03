// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Gives the Windows .exe its icon, name and version, as shown in Explorer and Task Manager.

fn main() {
    println!("cargo:rerun-if-changed=assets/buraq.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows")
        || std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc")
    {
        return;
    }
    let mut resource = winresource::WindowsResource::new();
    resource
        .set_icon("assets/buraq.ico")
        .set("ProductName", "Buraq")
        .set("FileDescription", "Buraq: send files end-to-end encrypted")
        .set("OriginalFilename", "buraq.exe")
        .set("InternalName", "buraq")
        .set("CompanyName", "Buraq")
        .set("LegalCopyright", "Buraq");
    if let Err(error) = resource.compile() {
        panic!("cannot embed the Windows resources: {error}");
    }
}
