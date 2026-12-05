// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! A real link, sent through a server, received both ways: straight from its sender on this
//! computer's network while the sender serves it, and from the server once it stops.
//! Needs a server in local development, which takes any person check from this computer:
//!   BURAQ_TEST_SERVER=http://api.buraq.localhost cargo test -p buraq-client --test nearby_link -- --ignored

#![cfg(unix)]

use anyhow::Result;
use buraq_client::{
    Cancel, Progress,
    http::Api,
    nearby::Share,
    payload::Payload,
    receive::Link,
    send::{self, Hooks, Options, Sent},
    state::StateDir,
};
use std::os::unix::fs::PermissionsExt;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use zeroize::Zeroizing;

#[derive(Default)]
struct Watch {
    link: Mutex<Option<String>>,
    nearby: AtomicBool,
}
impl Hooks for Watch {
    fn verify(&self) -> Result<Zeroizing<String>> {
        Ok(Zeroizing::new("local".into()))
    }
    fn link(&self, link: &str, _: &Sent) -> Result<()> {
        *self.link.lock().unwrap() = Some(link.to_owned());
        Ok(())
    }
}
impl Progress for Watch {
    fn set(&self, _: u64) {}
    fn activity(&self, label: &'static str) {
        if label == "Nearby" {
            self.nearby.store(true, Ordering::Relaxed);
        }
    }
}

#[test]
#[ignore = "needs a local server: set BURAQ_TEST_SERVER"]
fn a_link_comes_from_its_sender_nearby_then_from_the_server() {
    let Ok(server) = std::env::var("BURAQ_TEST_SERVER") else {
        return;
    };
    // A download folder must be one other people on this computer cannot write to.
    let dir = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let data: Vec<u8> = (0..(40u32 << 20))
        .map(|i| (i * 7 + i / 4099) as u8)
        .collect();
    let source = dir.path().join("film.bin");
    std::fs::write(&source, &data).unwrap();
    let payload = Arc::new(Payload::scan(std::slice::from_ref(&source)).unwrap());
    let api = Api::new(server).unwrap();
    let state = StateDir(dir.path().join("state"));
    std::fs::create_dir_all(&state.0).unwrap();
    std::fs::set_permissions(&state.0, std::fs::Permissions::from_mode(0o700)).unwrap();
    let hooks = Watch::default();
    let options = Options {
        max_downloads: Some(3),
        nearby: true,
        ..Options::default()
    };
    let sent = send::send(
        &api,
        &state,
        &payload,
        &options,
        &hooks,
        Arc::new(Watch::default()),
        &Cancel::new(),
    )
    .unwrap();
    let link = hooks.link.lock().unwrap().clone().unwrap();
    let sender = sent.nearby.clone().expect("the send was sealed for nearby");

    let receive = |name: &str, nearby: bool| {
        let found = Link::parse(&link).unwrap().find().unwrap();
        let unlocked = found.unlock(None).unwrap();
        let watch = Watch::default();
        let path = dir.path().join(name);
        found
            .receive(&state, &unlocked, &path, &watch, &Cancel::new(), nearby)
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), data, "{name}");
        watch.nearby.load(Ordering::Relaxed)
    };

    // The sender serves it: it comes straight from there.
    let share = Share::start(vec![sender.party()], payload.clone(), |_| {}).unwrap();
    assert!(receive("nearby.bin", true), "taken from the sender nearby");
    // A receiver who turned Nearby off still gets it from the server.
    assert!(!receive("off.bin", false));
    drop(share);
    // The sender has gone: the server has it.
    assert!(!receive("server.bin", true), "taken from the server");
}
