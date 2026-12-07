// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! The inbox in a terminal: what people delivered to you, who may deliver, and your devices.
//! Lists are data, so their rows go to stdout. Headings and hints go to stderr.

use crate::{download, ui};
use anstream::println;
use anyhow::{Context, Result};
use buraq_client::{
    http::{self, Api, hinted},
    inbox::{self, DecryptedItem, InboxDevice},
    session,
    state::{StateDir, now},
    verify::{self, SenderTrust},
};
use buraq_protocol::{
    ClientKind, DeliveryOutcomeStatus, DeliveryState, InboxItem, InboxListResponse, InboxPolicy,
    RecipientDeliveryResult, sanitize_filename,
};
use clap::Subcommand;
use std::{
    collections::HashSet,
    io::{self, IsTerminal},
    path::{Path, PathBuf},
};
use zeroize::Zeroizing;

#[derive(Subcommand)]
pub enum Action {
    /// Save a delivery. Leave out the number to save the newest one.
    #[command(visible_alias = "save")]
    Get {
        /// Its number in `buraq inbox`, or its delivery ID.
        item: Option<String>,
        /// Where to save it: a folder or a new file name.
        #[arg(short, long, value_name = "PATH")]
        output: Option<PathBuf>,
    },
    /// Print a delivery's receiving link, to open it in a browser.
    Link { item: String },
    /// Mark a delivery as read on all your devices.
    Read { item: String },
    /// Remove a delivery. Its key is deleted and that link can't be delivered again.
    #[command(visible_alias = "rm")]
    Dismiss { item: String },
    /// First-time senders, waiting quietly until you accept or block them.
    Requests,
    /// Let a request's sender deliver straight to your inbox from now on.
    Accept { item: String },
    /// Stop a handle from delivering to you and remove what they sent. They are not told.
    Block {
        /// A handle, or the number of something they sent.
        who: String,
    },
    /// Let a blocked handle reach you again.
    Unblock { handle: String },
    /// Who can deliver to you: requests, approved-only, self-only, anyone or off.
    #[command(visible_alias = "privacy")]
    Policy { mode: Option<String> },
    /// Stay open and show deliveries as they land.
    Watch,
    /// Compare safety numbers with someone, so only their verified devices get your links.
    Verify(VerifyArgs),
}

#[derive(clap::Args)]
pub struct VerifyArgs {
    /// Their handle, or self for your own devices. Leave out to list who you verified.
    pub who: Option<String>,
    /// Stop treating them as verified on this computer.
    #[arg(long)]
    pub forget: bool,
}

#[derive(Subcommand)]
pub enum DeviceAction {
    /// Show every device that can open your deliveries.
    List,
    /// Stop a device from opening new deliveries. Takes its number or ID.
    Revoke { device: String },
    /// Confirm the listed devices are yours and clear the new-device alert.
    #[command(visible_alias = "ack")]
    Recognize,
}

pub fn signed_in(api: &Api, state: &StateDir) -> Result<Zeroizing<String>> {
    token(api, state)
}

fn token(api: &Api, state: &StateDir) -> Result<Zeroizing<String>> {
    session::token(state, &api.origin)?.ok_or_else(|| {
        hinted(
            "you're not signed in on the command line",
            "Run `buraq login`. Receiving deliveries is free.",
        )
    })
}

fn local(api: &Api, state: &StateDir, token: &str) -> Result<InboxDevice> {
    InboxDevice::ensure_registered(
        api,
        state,
        token,
        ClientKind::Cli,
        "Command line",
        |request| {
            ui::title("Enable inbox on this terminal");
            ui::line("Enter this code in your browser and confirm with a passkey.");
            ui::row("open", ui::plain(&request.device_url));
            ui::row("enter", ui::amber(&request.code));
            if crate::host::no_browser().is_none() {
                crate::host::open_browser(&request.browser_url);
            }
            Ok(())
        },
        &buraq_client::Cancel::new(),
    )
}

fn dot(on: bool) -> String {
    match (on, ui::unicode()) {
        (true, true) => ui::amber("●"),
        (true, false) => ui::amber("*"),
        (false, _) => " ".into(),
    }
}

fn handle(raw: &str) -> String {
    ui::plain(&sanitize_filename(raw))
}

fn ago(unix: u64) -> String {
    let seconds = now().saturating_sub(unix);
    if seconds < 60 {
        "just now".into()
    } else {
        format!("{} ago", ui::span(seconds / 60 * 60))
    }
}

fn ends(unix: u64) -> String {
    match unix.saturating_sub(now()) {
        0 => "ended".into(),
        1..60 => "ends in under a minute".into(),
        left => format!("ends in {}", ui::span(left / 60 * 60)),
    }
}

/// What this device can see of a delivery without running any passphrase work.
enum Seen {
    Ready { name: String, size: u64 },
    Locked,
    Elsewhere,
    Unverified,
}

fn seen(device: &InboxDevice, item: &InboxItem, share: &str) -> Seen {
    match device.decrypt_item(item, share) {
        Ok(DecryptedItem::Ready { name, size, .. }) => Seen::Ready { name, size },
        Ok(DecryptedItem::Locked { .. }) => Seen::Locked,
        Ok(DecryptedItem::OtherDevice) => Seen::Elsewhere,
        Err(_) => Seen::Unverified,
    }
}

fn sender(item: &InboxItem, trust: SenderTrust) -> String {
    let from = if item.is_self {
        "from your devices".into()
    } else {
        format!("from @{}", handle(&item.sender_handle))
    };
    match trust {
        SenderTrust::Verified => format!(
            "{from} {}",
            ui::good(if ui::unicode() {
                "✓ verified"
            } else {
                "(verified)"
            })
        ),
        SenderTrust::Unconfirmed => format!("{from} {}", ui::warm("(not from a verified device)")),
        SenderTrust::Unverified => from,
    }
}

fn downloads_left(item: &InboxItem) -> Option<u32> {
    buraq_protocol::downloads_left(item.max_downloads, item.download_count)
}

fn show(number: usize, item: &InboxItem, seen: &Seen, trust: SenderTrust) {
    let fresh = item.read_unix.is_none() && item.state == DeliveryState::Inbox;
    let room = ui::width().clamp(48, 110) - 22;
    let (title, size) = match seen {
        Seen::Ready { name, size } => (
            ui::strong(ui::shorten(&ui::plain(name), room)),
            ui::dim(ui::size(*size)),
        ),
        Seen::Locked => (ui::strong("Passphrase protected"), ui::dim("locked")),
        Seen::Elsewhere => (ui::dim("Sealed for another of your devices"), String::new()),
        Seen::Unverified => (ui::warm("Couldn't be opened on this device"), String::new()),
    };
    println!("  {number:>2} {} {title}  {size}", dot(fresh));
    let left = match downloads_left(item) {
        None => "no download limit".to_owned(),
        Some(0) => "no downloads left".to_owned(),
        Some(1) => "1 download left".to_owned(),
        Some(n) => format!("{n} downloads left"),
    };
    let facts = [
        sender(item, trust),
        ago(item.created_unix),
        ends(item.expires_unix),
        left,
    ];
    println!("       {}", ui::dim(facts.join(" · ")));
}

fn index_path(state: &StateDir, api: &Api) -> PathBuf {
    session::session_file(state, &api.origin).with_extension("inbox-index.json")
}

/// The numbers in the last list, so `buraq inbox get 2` means what was on screen.
fn remember(state: &StateDir, path: &Path, shown: &[&InboxItem]) -> Result<()> {
    let mut index = tempfile::NamedTempFile::new_in(&state.0)?;
    #[cfg(windows)]
    buraq_client::win::make_private(index.path(), false)?;
    serde_json::to_writer(
        &mut index,
        &shown
            .iter()
            .map(|i| i.delivery_id.as_str())
            .collect::<Vec<_>>(),
    )?;
    index.as_file().sync_all()?;
    index.persist(path)?;
    Ok(())
}

fn pick(path: &Path, item: &str) -> Result<String> {
    let item = item.trim();
    let Ok(number) = item.parse::<usize>() else {
        return Ok(item.to_owned());
    };
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|_| {
        hinted(
            "there is no list to count from yet",
            "Run `buraq inbox` first, or use a delivery ID.",
        )
    })?;
    let ids: Vec<String> = serde_json::from_reader(file.take(32 * 1024))?;
    number
        .checked_sub(1)
        .and_then(|n| ids.get(n))
        .cloned()
        .ok_or_else(|| {
            hinted(
                format!("there was no number {number} in the last list"),
                "Run `buraq inbox` to see the numbers again.",
            )
        })
}

fn sorted(api: &Api, token: &str, device: &InboxDevice) -> Result<InboxListResponse> {
    let mut list = inbox::list_inbox(api, token, device)?;
    list.items
        .sort_by_key(|i| std::cmp::Reverse(i.created_unix));
    Ok(list)
}

fn find<'a>(list: &'a InboxListResponse, id: &str) -> Result<&'a InboxItem> {
    list.items
        .iter()
        .find(|i| i.delivery_id == id)
        .ok_or_else(|| {
            hinted(
                "that delivery has ended or was removed",
                "Run `buraq inbox` to see what is there now.",
            )
        })
}

pub fn run(api: &Api, state: &StateDir, action: Option<Action>, json: bool) -> Result<()> {
    let token = token(api, state)?;
    let device = local(api, state, &token)?;
    let index = index_path(state, api);
    match action {
        None => list(api, state, &token, &device, &index, false, json),
        Some(Action::Requests) => list(api, state, &token, &device, &index, true, json),
        Some(Action::Watch) => watch(api, token, &device),
        Some(Action::Verify(args)) => verify_contact(api, state, &token, args),
        Some(Action::Policy { mode }) => policy(api, &token, mode),
        Some(Action::Unblock { handle: who }) => {
            let who = who.trim().trim_start_matches('@').to_owned();
            inbox::unblock_handle(api, &token, &who)?;
            ui::done(format!("@{} can reach you again.", handle(&who)));
            Ok(())
        }
        Some(Action::Block { who }) => {
            let target = if who.trim().parse::<usize>().is_ok() {
                let list = sorted(api, &token, &device)?;
                let item = find(&list, &pick(&index, &who)?)?;
                anyhow::ensure!(!item.is_self, "that came from your own devices");
                item.sender_handle.clone()
            } else {
                who.trim().trim_start_matches('@').to_owned()
            };
            inbox::block_handle(api, &token, &target)?;
            ui::done(format!(
                "@{} is blocked. What they sent is gone, and they are not told.",
                handle(&target)
            ));
            ui::note(format!(
                "Changed your mind? {}",
                ui::strong(format!("buraq inbox unblock {}", handle(&target)))
            ));
            Ok(())
        }
        Some(Action::Get { item, output }) => {
            let list = sorted(api, &token, &device)?;
            let item = match item {
                Some(item) => find(&list, &pick(&index, &item)?)?,
                None => list
                    .items
                    .iter()
                    .filter(|i| i.state == DeliveryState::Inbox)
                    .max_by_key(|i| (i.read_unix.is_none(), i.created_unix))
                    .ok_or_else(|| {
                        hinted(
                            "there is nothing in your inbox yet",
                            "Deliveries land here when someone sends to your handle.",
                        )
                    })?,
            };
            if item.state == DeliveryState::Request {
                return Err(hinted(
                    format!(
                        "@{} is a new sender, waiting in Requests",
                        handle(&item.sender_handle)
                    ),
                    "Accept them first with `buraq inbox accept <number>`, or block them.",
                ));
            }
            let share = http::share_origin(&api.origin)?;
            let opened = device.decrypt_item(item, &share).map_err(|_| {
                hinted(
                    "this delivery couldn't be verified, so it was not opened",
                    "Ask the sender to deliver it again, or remove it with `buraq inbox dismiss`.",
                )
            })?;
            let link = opened.link().ok_or_else(|| {
                hinted(
                    "this delivery was sealed for another of your devices",
                    "Open it there, or ask the sender to deliver it again.",
                )
            })?;
            if matches!(opened, DecryptedItem::Locked { .. }) {
                ui::note(if item.is_self {
                    "Protected by the passphrase you set.".to_owned()
                } else {
                    format!(
                        "Protected by a passphrase. @{} shares it with you separately.",
                        handle(&item.sender_handle)
                    )
                });
            }
            download::run(link, output, true)?;
            inbox::mark_read(api, &token, &item.delivery_id)
        }
        Some(Action::Link { item }) => {
            let list = sorted(api, &token, &device)?;
            let item = find(&list, &pick(&index, &item)?)?;
            let share = http::share_origin(&api.origin)?;
            let opened = device.decrypt_item(item, &share)?;
            let link = opened
                .link()
                .context("this delivery was sealed for another of your devices")?;
            println!("{link}");
            if link.contains("#r.") {
                ui::warn("This link opens without the passphrase. Keep it to yourself.");
            } else {
                ui::note("Anyone with this link can download it while it lasts.");
            }
            Ok(())
        }
        Some(Action::Read { item }) => {
            let id = pick(&index, &item)?;
            inbox::mark_read(api, &token, &id)?;
            ui::done("Marked as read on all your devices.");
            Ok(())
        }
        Some(Action::Accept { item }) => {
            let list = sorted(api, &token, &device)?;
            let item = find(&list, &pick(&index, &item)?)?;
            inbox::accept_request(api, &token, &item.delivery_id)?;
            ui::done(format!(
                "@{} can now deliver straight to your inbox. What they sent moved there.",
                handle(&item.sender_handle)
            ));
            Ok(())
        }
        Some(Action::Dismiss { item }) => {
            let id = pick(&index, &item)?;
            inbox::dismiss(api, &token, &id)?;
            ui::done("Removed. Its key is deleted, and that link can't be delivered to you again.");
            Ok(())
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn list(
    api: &Api,
    state: &StateDir,
    token: &str,
    device: &InboxDevice,
    index: &Path,
    requests: bool,
    json: bool,
) -> Result<()> {
    let list = sorted(api, token, device)?;
    let share = http::share_origin(&api.origin)?;
    let shown: Vec<&InboxItem> = list
        .items
        .iter()
        .filter(|i| (i.state == DeliveryState::Request) == requests)
        .collect();
    remember(state, index, &shown)?;
    let views: Vec<Seen> = shown.iter().map(|i| seen(device, i, &share)).collect();
    let pins = verify::to_pinned(verify::pins(state, &api.origin, &device.account_id)?);
    let trusts: Vec<SenderTrust> = shown
        .iter()
        .map(|i| verify::sender_trust(i, device.sender_confirmed(i), &pins))
        .collect();
    if json {
        let rows: Vec<serde_json::Value> = shown
            .iter()
            .zip(&views)
            .zip(&trusts)
            .enumerate()
            .map(|(n, ((item, view), trust))| {
                let (state, name, size) = match view {
                    Seen::Ready { name, size } => ("ready", Some(name.clone()), Some(*size)),
                    Seen::Locked => ("locked", None, None),
                    Seen::Elsewhere => ("other_device", None, None),
                    Seen::Unverified => ("unverified", None, None),
                };
                serde_json::json!({
                    "number": n + 1,
                    "id": item.delivery_id,
                    "transfer_id": String::from(item.transfer_id),
                    "from": item.sender_handle,
                    "from_self": item.is_self,
                    "sender": trust.as_str(),
                    "request": item.state == DeliveryState::Request,
                    "unread": item.read_unix.is_none(),
                    "state": state,
                    "name": name,
                    "size": size,
                    "created_unix": item.created_unix,
                    "expires_unix": item.expires_unix,
                    "downloads_left": downloads_left(item),
                })
            })
            .collect();
        println!("{}", serde_json::to_string_pretty(&rows)?);
        return Ok(());
    }
    let fresh = shown.iter().filter(|i| i.read_unix.is_none()).count();
    if requests {
        ui::title(match shown.len() {
            0 => "No requests".to_owned(),
            1 => "1 request".to_owned(),
            n => format!("{n} requests"),
        });
        ui::note("First-time senders wait here, muted. Accept one to let them reach your inbox.");
    } else {
        ui::title(match (shown.len(), fresh) {
            (0, _) => "Your inbox is clear".to_owned(),
            (n, 0) => format!("Inbox  {}", ui::dim(format!("{n} waiting"))),
            (n, f) => format!("Inbox  {}", ui::amber(format!("{f} new of {n}"))),
        });
    }
    ui::blank();
    for (n, ((item, view), trust)) in shown.iter().zip(&views).zip(&trusts).enumerate() {
        show(n + 1, item, view, *trust);
    }
    if shown.is_empty() {
        ui::line(if requests {
            "No one new is waiting. First-time senders appear here quietly."
        } else {
            "Links delivered to your handle land here. Nothing downloads until you ask."
        });
    } else if requests {
        ui::blank();
        ui::note(format!(
            "{} lets them in. {} turns them away quietly.",
            ui::strong("buraq inbox accept <n>"),
            ui::strong("buraq inbox block <n>")
        ));
    } else {
        ui::blank();
        ui::note(format!(
            "{} saves the newest. {} saves that one.",
            ui::strong("buraq inbox get"),
            ui::strong("buraq inbox get <n>")
        ));
        if views.iter().any(|v| matches!(v, Seen::Locked)) {
            ui::note(
                "Passphrase protected ones ask for it as they save. The sender shares it separately.",
            );
        }
    }
    if !requests && list.requests_count > 0 {
        ui::note(format!(
            "{} waiting from new senders: {}",
            match list.requests_count {
                1 => "1 request".to_owned(),
                n => format!("{n} requests"),
            },
            ui::strong("buraq inbox requests")
        ));
    }
    if list.unacknowledged_devices > 0 {
        ui::warn(format!(
            "A new device can open your deliveries. Make sure it is yours: {}",
            ui::strong("buraq devices")
        ));
    }
    ui::blank();
    Ok(())
}

fn watch(api: &Api, token: Zeroizing<String>, device: &InboxDevice) -> Result<()> {
    let share = http::share_origin(&api.origin)?;
    let mut known: HashSet<String> = sorted(api, &token, device)?
        .items
        .into_iter()
        .map(|i| i.delivery_id)
        .collect();
    ui::title("Watching your inbox");
    ui::note("Deliveries show here as they land. Nothing downloads by itself. Ctrl+C to stop.");
    ui::blank();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let _monitor = inbox::InboxMonitor::start(api, token.clone(), move || {
        let _ = tx.try_send(());
    });
    while rx.recv().is_ok() {
        let Ok(list) = sorted(api, &token, device) else {
            continue;
        };
        for item in list
            .items
            .iter()
            .rev()
            .filter(|i| !known.contains(&i.delivery_id))
        {
            if item.state == DeliveryState::Request {
                println!(
                    "  {} New request from @{}. See it with {}",
                    ui::dim(if ui::unicode() { "○" } else { "o" }),
                    handle(&item.sender_handle),
                    ui::strong("buraq inbox requests")
                );
                continue;
            }
            let what = match seen(device, item, &share) {
                Seen::Ready { name, size } => format!(
                    "{} {}",
                    ui::strong(ui::plain(&name)),
                    ui::dim(ui::size(size))
                ),
                Seen::Locked => ui::strong("a passphrase protected file"),
                Seen::Elsewhere => ui::dim("something sealed for another device"),
                Seen::Unverified => ui::warm("something that couldn't be verified"),
            };
            let who = if item.is_self {
                "Your devices sent".to_owned()
            } else {
                format!("@{} sent", handle(&item.sender_handle))
            };
            println!("  {} {who} {what}", dot(true));
            println!("       {}", ui::dim("Save it with buraq inbox get"));
        }
        known = list.items.into_iter().map(|i| i.delivery_id).collect();
    }
    Ok(())
}

const MODES: [(InboxPolicy, &str, &str); 5] = [
    (
        InboxPolicy::Requests,
        "requests",
        "New senders wait in Requests until you accept them. Recommended",
    ),
    (
        InboxPolicy::ApprovedOnly,
        "approved-only",
        "Only senders you accepted, and your own devices",
    ),
    (InboxPolicy::SelfOnly, "self-only", "Only your own devices"),
    (
        InboxPolicy::Anyone,
        "anyone",
        "Any eligible sender lands straight in your inbox",
    ),
    (
        InboxPolicy::Off,
        "off",
        "Nobody. What is already here stays until it ends",
    ),
];

fn policy(api: &Api, token: &str, mode: Option<String>) -> Result<()> {
    if let Some(mode) = mode {
        let chosen = InboxPolicy::parse(mode.trim()).ok_or_else(|| {
            hinted(
                "that is not an inbox setting",
                "Use requests, approved-only, self-only, anyone or off.",
            )
        })?;
        inbox::set_policy(api, token, chosen)?;
    }
    let settings = inbox::get_settings(api, token)?;
    if !io::stdout().is_terminal() {
        println!("{}", settings.policy.as_str());
    }
    ui::title("Who can deliver to you");
    for (value, name, says) in MODES {
        let current = value == settings.policy;
        let mark = match (current, ui::unicode()) {
            (true, true) => ui::good("●"),
            (true, false) => ui::good(">"),
            (false, true) => ui::dim("○"),
            (false, false) => " ".into(),
        };
        let name = format!("{name:<14}");
        if current {
            ui::line(format!("{mark} {} {says}", ui::strong(name)));
        } else {
            ui::line(format!("{mark} {} {}", ui::dim(name), ui::dim(says)));
        }
    }
    ui::blank();
    let people = |list: &[buraq_protocol::InboxPeer]| {
        if list.is_empty() {
            ui::dim("nobody yet")
        } else {
            list.iter()
                .map(|p| format!("@{}", handle(&p.handle)))
                .collect::<Vec<_>>()
                .join(", ")
        }
    };
    ui::row("accepted", people(settings.approved.as_slice()));
    ui::row("blocked", people(settings.blocked.as_slice()));
    ui::blank();
    ui::note(format!(
        "Change it with {}",
        ui::strong("buraq inbox policy <setting>")
    ));
    ui::blank();
    Ok(())
}

fn kind(kind: ClientKind) -> &'static str {
    match kind {
        ClientKind::Cli => "command line",
        ClientKind::Desktop => "desktop app",
        ClientKind::Web => "browser",
        ClientKind::Android => "Android app",
    }
}

pub fn devices(api: &Api, state: &StateDir, action: Option<DeviceAction>) -> Result<()> {
    let token = token(api, state)?;
    let here = InboxDevice::load(state, api)?.map(|d| d.device_id);
    let mut listed = inbox::list_devices(api, &token)?.devices;
    listed.sort_by_key(|d| d.created_unix);
    match action {
        Some(DeviceAction::Recognize) => {
            inbox::acknowledge_devices(api, &token)?;
            ui::done("Noted. The new-device alert is cleared on all your devices.");
            Ok(())
        }
        Some(DeviceAction::Revoke { device }) => {
            let device = device.trim();
            let chosen = match device.parse::<usize>() {
                Ok(n) => n.checked_sub(1).and_then(|n| listed.get(n)),
                Err(_) => listed.iter().find(|d| d.device_id == device),
            }
            .ok_or_else(|| {
                hinted(
                    "there is no such device",
                    "Run `buraq devices` to see their numbers.",
                )
            })?;
            let label = ui::plain(&sanitize_filename(&chosen.label));
            if ui::can_ask()
                && !ui::confirm(&format!(
                    "Revoke {label}? It stops opening new deliveries, and anything sealed only for it is lost."
                ))?
            {
                ui::note("Kept it.");
                return Ok(());
            }
            if here.as_deref() == Some(chosen.device_id.as_str()) {
                InboxDevice::revoke_local(api, state, &token)?;
                ui::done("Revoked this device. `buraq inbox` sets it up again with a new key.");
            } else {
                inbox::revoke_device(api, &token, &chosen.device_id)?;
                ui::done(format!("Revoked {label}."));
            }
            Ok(())
        }
        Some(DeviceAction::List) | None => {
            ui::title(match listed.len() {
                0 => "No devices can open your deliveries yet".to_owned(),
                1 => "1 device can open your deliveries".to_owned(),
                n => format!("{n} devices can open your deliveries"),
            });
            ui::blank();
            for (n, d) in listed.iter().enumerate() {
                let mut tags = Vec::new();
                if here.as_deref() == Some(d.device_id.as_str()) {
                    tags.push(ui::good("this device"));
                }
                if d.unacknowledged {
                    tags.push(ui::warm("new"));
                }
                println!(
                    "  {:>2}  {}  {}",
                    n + 1,
                    ui::strong(ui::plain(&sanitize_filename(&d.label))),
                    tags.join(" ")
                );
                println!(
                    "      {}",
                    ui::dim(format!(
                        "{} · added {} · active {}",
                        kind(d.client_kind),
                        ago(d.created_unix),
                        ago(d.last_seen_unix)
                    ))
                );
                println!("      {}", ui::dim(ui::plain(&d.fingerprint)));
            }
            ui::blank();
            if listed.iter().any(|d| d.unacknowledged) {
                ui::warn(format!(
                    "A device was added since you last checked. Not yours? {}",
                    ui::strong("buraq devices revoke <n>")
                ));
                ui::note(format!(
                    "All yours? {}",
                    ui::strong("buraq devices recognize")
                ));
            } else {
                ui::note(format!(
                    "Each device keeps its own key; Buraq never holds them. Not yours? {}",
                    ui::strong("buraq devices revoke <n>")
                ));
            }
            ui::blank();
            Ok(())
        }
    }
}

/// Who a delivery reached, beside the link or after `buraq deliver`.
pub fn receipts(results: &[RecipientDeliveryResult]) {
    let named = |status: DeliveryOutcomeStatus| {
        results
            .iter()
            .filter(|r| r.status == status)
            .map(|r| format!("@{}", handle(&r.handle)))
            .collect::<Vec<_>>()
    };
    let delivered = named(DeliveryOutcomeStatus::Delivered);
    if !delivered.is_empty() {
        ui::done(format!(
            "Delivered to {}. It is waiting in their inbox.",
            delivered.join(", ")
        ));
    }
    let had = named(DeliveryOutcomeStatus::AlreadyDelivered);
    if !had.is_empty() {
        ui::note(format!("{} already had this link.", had.join(", ")));
    }
    for missed in named(DeliveryOutcomeStatus::Unavailable) {
        ui::warn(format!(
            "{missed} couldn't take it. Share the link with them another way."
        ));
    }
}

pub fn deliver(
    api: &Api,
    state: &StateDir,
    link: &str,
    recipients: &[String],
    include_new_devices: bool,
) -> Result<()> {
    let token = token(api, state)?;
    let link = if link.contains('#') {
        Zeroizing::new(link.to_owned())
    } else {
        let id = crate::manage::transfer_id(link)?;
        buraq_client::saved_links::SavedLinks::new(state)
            .snapshot(None)?
            .links
            .into_iter()
            .find(|(saved, _)| *saved == id)
            .map(|(_, l)| l)
            .ok_or_else(|| {
                hinted(
                    "this computer has no saved link with that ID",
                    "Pass the whole link, including the part after #.",
                )
            })?
    };
    let device = InboxDevice::load(state, api)?;
    let sealing = ui::Progress::spinner("Sealing the key for each of their devices…");
    let reply = inbox::deliver_link(
        api,
        &token,
        state,
        &link,
        recipients,
        device.as_ref(),
        include_new_devices,
    );
    drop(sealing);
    let reply = reply?;
    receipts(&reply.results);
    if let Some(note) = reply.held_back_note() {
        ui::warn(note);
        ui::note(format!(
            "{} includes the new devices once, without verifying.",
            ui::strong("--include-new-devices")
        ));
    }
    Ok(())
}

fn groups(number: &str) -> Vec<String> {
    number
        .as_bytes()
        .chunks(5)
        .map(|c| String::from_utf8_lossy(c).into_owned())
        .collect()
}

/// Verifying works without an inbox device of your own. Without one, the other person can still
/// check your devices once you enable the inbox and verify again.
pub fn verify_contact(api: &Api, state: &StateDir, token: &str, args: VerifyArgs) -> Result<()> {
    let Some(who) = args.who else {
        return list_verified(api, state, token);
    };
    let who = who.trim().trim_start_matches('@').to_owned();
    let found = verify::prepare(api, token, state, &who).map_err(|e| {
        if http::has_status(&e, reqwest::StatusCode::NOT_FOUND) {
            hinted(
                format!("@{} can't be verified from here yet", handle(&who)),
                "You can verify people you exchanged deliveries with, approved, or can deliver to.",
            )
        } else {
            e
        }
    })?;
    if args.forget {
        if verify::forget(state, &api.origin, &found.me, &found.account_id)? {
            ui::done(format!(
                "@{} is no longer verified on this computer.",
                handle(&found.handle)
            ));
        } else {
            ui::note(format!("@{} was not verified here.", handle(&found.handle)));
        }
        return Ok(());
    }
    let name = if found.own {
        "your own devices".to_owned()
    } else {
        format!("@{}", handle(&found.handle))
    };
    ui::title(format!("Safety number with {name}"));
    ui::blank();
    let groups = groups(&found.safety_number);
    for row in groups.chunks(4) {
        println!("    {}", ui::strong(row.join("  ")));
    }
    ui::blank();
    if found.own {
        ui::line("Open Verify on another of your devices and check it shows the same number.");
    } else {
        ui::line(format!(
            "Ask {name} to run {} or open Verify in the app, then compare the numbers in person, on a call, or over a channel you trust.",
            ui::strong(format!("buraq verify {}", handle(&found.my_handle)))
        ));
    }
    ui::line(ui::dim(format!(
        "Covers {} of their devices and {} of yours. Adding or removing a device changes the number.",
        found.devices.len(),
        found.my_devices.len()
    )));
    if let Some(pin) = &found.pinned {
        ui::blank();
        if found.added.is_empty() && found.removed.is_empty() {
            ui::done(format!("Verified {}.", ago(pin.verified_unix)));
        } else if !found.added.is_empty() {
            ui::warn(format!(
                "{} new device(s) since you verified {}. Links go only to the verified devices until you verify again.",
                found.added.len(),
                ago(pin.verified_unix)
            ));
        } else {
            ui::note(format!(
                "{} verified device(s) are gone. The rest are still verified.",
                found.removed.len()
            ));
        }
    }
    if found.devices.is_empty() {
        ui::blank();
        ui::warn(format!(
            "There are no inbox devices for {name} yet, so there is nothing to verify."
        ));
        return Ok(());
    }
    if !ui::can_ask() {
        ui::note("Run this in a terminal to confirm the numbers match.");
        return Ok(());
    }
    ui::blank();
    if ui::confirm("Do the numbers match exactly?")? {
        verify::confirm(state, &api.origin, &found)?;
        ui::done(format!(
            "{name} verified on this computer. Their devices are pinned here, and new ones need your OK."
        ));
    } else {
        ui::warn(
            "Nothing was saved. If the numbers differ, don't verify, and tell them by another route.",
        );
    }
    Ok(())
}

fn list_verified(api: &Api, state: &StateDir, token: &str) -> Result<()> {
    let profile: serde_json::Value = http::json(http::send(
        api.http
            .get(format!("{}/v1/me", api.origin))
            .bearer_auth(token),
        false,
    )?)?;
    let me = profile["account_id"].as_str().unwrap_or_default();
    let pins = verify::pins(state, &api.origin, me)?;
    ui::title(match pins.len() {
        0 => "No one verified yet".to_owned(),
        1 => "1 verified contact".to_owned(),
        n => format!("{n} verified contacts"),
    });
    ui::blank();
    for pin in pins.values() {
        ui::row(
            &format!("@{}", handle(&pin.handle)),
            ui::dim(format!(
                "{} device(s), verified {}",
                pin.keys.len(),
                ago(pin.verified_unix)
            )),
        );
    }
    if pins.is_empty() {
        ui::line("Verifying someone makes sure your links reach only their real devices.");
    }
    ui::blank();
    ui::note(format!(
        "{} compares safety numbers with someone.",
        ui::strong("buraq verify <handle>")
    ));
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn delivery_names_cannot_control_the_terminal_or_its_clipboard() {
        let malicious = "../\x1b]52;c;YXR0YWNr\x07\u{202e}invoice.pdf\n";
        let shown = crate::ui::plain(&buraq_protocol::sanitize_filename(malicious));
        assert!(!shown.chars().any(char::is_control));
        assert!(!shown.contains('\u{202e}'));
        assert!(!shown.contains('/'));
    }
}
