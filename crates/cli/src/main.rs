// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
#![deny(unsafe_code)]

mod account;
mod download;
mod host;
mod inbox;
mod manage;
mod nearby;
mod release;
mod share;
mod support;
mod ui;
mod update;
mod upload;

// The CLI uses the same transfer engine as the desktop app and opens its own state directory.
#[cfg(windows)]
use buraq_client::win;
use buraq_client::{http, payload, state};

use account::Invitation;
use anyhow::{Context, Result, bail, ensure};
use clap::{Args, CommandFactory, Parser, Subcommand};
use rand_core::{OsRng, RngCore};
use serde_json::json;
use state::StateDir;
use std::{
    env,
    fs::OpenOptions,
    io::{self, BufRead, Read, Write},
    path::PathBuf,
    process::{Command, ExitCode, Stdio},
};
use upload::Sent;
use zeroize::Zeroizing;

const DEFAULT_SERVER: &str = match option_env!("BURAQ_DEFAULT_SERVER") {
    Some(server) => server,
    None => "http://api.buraq.localhost",
};

#[derive(Parser)]
#[command(
    name = "buraq",
    version,
    about = "Send files of any kind, end-to-end encrypted, with one link.",
    styles = ui::HELP,
    after_help = "Examples:
  buraq send holiday.mov              Share a file. The link is ready at once
  buraq send ./photos --expires 2h    Share a folder for two hours
  buraq receive \"<link>\"              Save what someone sent you
  buraq send cut.mov --to maya        Deliver it straight to @maya's inbox
  buraq send film.mov --nearby        Hand it to someone on the same network, even offline
  buraq get falcon-lantern-tulip-kayak-cedar-pebble   Receive with a nearby code
  buraq inbox                         See what people delivered to you
  buraq verify maya                   Compare safety numbers with @maya
  buraq list                          See your open links
  buraq login                         Sign in, with or without a browser
  buraq update                        Get the newest version

Run `buraq help <command>` for every option."
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,
}
#[derive(Subcommand)]
enum Commands {
    /// Share files or folders. The link works before the upload finishes.
    #[command(visible_alias = "share")]
    Send(SendArgs),
    /// Links people delivered to your handle. Nothing downloads until you ask.
    #[command(visible_alias = "in")]
    Inbox {
        #[command(subcommand)]
        action: Option<inbox::Action>,
        /// Print the list as JSON, for scripts.
        #[arg(long, global = true)]
        json: bool,
        #[command(flatten)]
        target: ServerArgs,
    },
    /// The devices that can open your deliveries. Revoke any you don't recognize.
    Devices {
        #[command(subcommand)]
        action: Option<inbox::DeviceAction>,
        #[command(flatten)]
        target: ServerArgs,
    },
    /// Deliver a link you made straight to Buraq handles.
    Deliver {
        /// The whole link, or the transfer ID of a link saved on this computer.
        link: String,
        /// Handles to deliver to, or self for your own devices. Repeat or separate with commas.
        #[arg(long, required = true, value_delimiter = ',', value_name = "HANDLE")]
        to: Vec<String>,
        /// Also send to devices a verified recipient added since you verified them.
        #[arg(long)]
        include_new_devices: bool,
        #[command(flatten)]
        target: ServerArgs,
    },
    /// Compare safety numbers with someone, so your links reach only their real devices.
    Verify {
        #[command(flatten)]
        args: inbox::VerifyArgs,
        #[command(flatten)]
        target: ServerArgs,
    },
    /// Save what someone sent you, from a link or a nearby code. Reads it from stdin if you
    /// leave it out.
    #[command(visible_alias = "get")]
    Receive {
        /// The whole link, including the part after #, or the six words of a nearby code.
        #[arg(value_name = "LINK_OR_CODE", num_args = 0..)]
        link: Vec<String>,
        /// Where to save it: a folder or a new file name.
        #[arg(short, long, value_name = "PATH")]
        output: Option<PathBuf>,
        /// Always download a link from the server, even when the sender's computer is on this
        /// network.
        #[arg(long)]
        no_nearby: bool,
    },
    /// Show links saved by the command line and their upload status.
    #[command(visible_alias = "ls")]
    List {
        /// Ask for the optional saved-links passphrase and show the links.
        #[arg(long)]
        unlock: bool,
    },
    /// Lock the command line’s saved links with a passphrase.
    LinksLock {
        /// Turn off the passphrase lock.
        #[arg(long)]
        disable: bool,
    },
    /// Resume an upload saved by the command line.
    Resume {
        /// The transfer ID, or the whole link.
        #[arg(value_name = "LINK_OR_ID", allow_hyphen_values = true)]
        transfer_id: String,
        #[command(flatten)]
        target: ServerArgs,
    },
    /// Close a link now. Stops downloads and deletes its files.
    #[command(visible_alias = "close")]
    Burn {
        /// The transfer ID, or the whole link.
        #[arg(value_name = "LINK_OR_ID", allow_hyphen_values = true)]
        transfer_id: String,
        #[command(flatten)]
        target: ServerArgs,
    },
    /// Sign in to the command line. Approve a short code from any device, even over SSH.
    Login {
        #[command(flatten)]
        target: ServerArgs,
        /// Show a code to enter on another device instead of opening a browser here.
        #[arg(long, visible_alias = "device")]
        no_browser: bool,
        /// Read a session token from stdin, for scripts. See `buraq token`.
        #[arg(long, conflicts_with = "no_browser")]
        with_token: bool,
    },
    /// Approve a code shown by `buraq login` on another computer.
    Approve {
        /// The code on the other screen, like 7K3M-Q9TX.
        code: String,
        #[command(flatten)]
        target: ServerArgs,
        /// Approve without asking.
        #[arg(short, long)]
        yes: bool,
    },
    /// Print a separate session token for a script or a server.
    Token {
        #[command(flatten)]
        target: ServerArgs,
        /// Show a code to enter on another device instead of opening a browser here.
        #[arg(long, visible_alias = "device")]
        no_browser: bool,
    },
    /// Sign out of the command line.
    Logout(ServerArgs),
    /// Show your account, plan and what is left of it.
    Whoami(ServerArgs),
    /// Check the connection, your session and this computer.
    Doctor(ServerArgs),
    /// Get the newest Buraq. Checks Buraq's signature before anything changes.
    #[command(visible_alias = "upgrade")]
    Update {
        /// Only say whether a new version is out. Prints its number to stdout if there is one.
        #[arg(long)]
        check: bool,
        /// Update without asking.
        #[arg(short, long)]
        yes: bool,
        #[command(flatten)]
        target: ServerArgs,
    },
    /// Print tab completions for your shell.
    Completions { shell: clap_complete::Shell },
}

#[derive(Args)]
struct ServerArgs {
    /// Buraq server to use.
    #[arg(long, global = true, env = "BURAQ_SERVER", value_name = "URL", default_value = DEFAULT_SERVER, hide_default_value = true, hide_env_values = true)]
    server: String,
}

impl ServerArgs {
    fn api(&self) -> Result<http::Api> {
        http::Api::new(http::origin(&self.server)?)
    }
}

#[derive(Args)]
struct SendArgs {
    /// Files and folders. More than one becomes a ZIP.
    #[arg(required = true, value_name = "PATH")]
    files: Vec<PathBuf>,
    /// Also deliver the link straight to these Buraq handles, or self for your own devices.
    #[arg(
        long,
        value_delimiter = ',',
        value_name = "HANDLE",
        conflicts_with = "anonymous"
    )]
    to: Vec<String>,
    /// Let inbox recipients open it without typing the passphrase. Anyone else still needs it.
    #[arg(long, requires_all = ["passphrase", "to"])]
    include_passphrase: bool,
    /// Also send to devices a verified recipient added since you verified them.
    #[arg(long, requires = "to")]
    include_new_devices: bool,
    /// How long the link works, like 10m, 1h30m or 7d. The server chooses the default.
    #[arg(
        short,
        long,
        value_name = "TIME",
        conflicts_with = "ttl_minutes",
        help_heading = "The link"
    )]
    expires: Option<String>,
    /// How long the link works, in minutes.
    #[arg(long, value_name = "MINUTES", hide = true)]
    ttl_minutes: Option<u32>,
    /// How many times it can be downloaded, or `unlimited` where your plan allows it. The server
    /// chooses the default.
    #[arg(short = 'n', long, value_name = "COUNT", value_parser = parse_downloads, help_heading = "The link")]
    max_downloads: Option<u16>,
    /// One download, then it is gone.
    #[arg(
        long,
        visible_alias = "once",
        conflicts_with = "max_downloads",
        help_heading = "The link"
    )]
    burn_after_reading: bool,
    /// Also require a passphrase. Press Enter at the prompt to have one made.
    #[arg(short, long, help_heading = "The link")]
    passphrase: bool,
    /// Stay here and show progress until the upload is done.
    #[arg(short, long, help_heading = "This terminal")]
    wait: bool,
    /// Don’t copy the link.
    #[arg(long, help_heading = "This terminal")]
    no_clipboard: bool,
    /// Always show a QR code.
    #[arg(long, conflicts_with = "no_qr", help_heading = "This terminal")]
    qr: bool,
    /// Never show a QR code.
    #[arg(long, help_heading = "This terminal")]
    no_qr: bool,
    /// Send straight to someone on this network with a six-word code instead of a link.
    /// Nothing is uploaded, so it works offline and has no size limit. Stays until it is
    /// received (`-n` for more people) or `--expires`.
    #[arg(
        long,
        conflicts_with_all = ["to", "passphrase", "wait", "anonymous", "qr", "no_browser", "include_passphrase", "include_new_devices"],
        help_heading = "Nearby"
    )]
    nearby: bool,
    /// Send as a guest even if you are signed in.
    #[arg(long, help_heading = "Account")]
    anonymous: bool,
    /// Show a code to enter on another device instead of opening a browser here.
    #[arg(long, visible_alias = "device", help_heading = "Account")]
    no_browser: bool,
    #[command(flatten)]
    target: ServerArgs,
}
/// A download count, or `unlimited` for a link with no limit.
fn parse_downloads(raw: &str) -> std::result::Result<u16, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "unlimited" | "no-limit" | "none" => Ok(buraq_protocol::UNLIMITED_DOWNLOADS),
        n => n
            .parse::<u16>()
            .ok()
            .filter(|n| *n >= 1)
            .ok_or_else(|| "use a number from 1, or `unlimited`".to_owned()),
    }
}
impl SendArgs {
    pub(crate) fn effective_max_downloads(&self) -> Result<Option<u16>> {
        if self.burn_after_reading {
            return Ok(Some(1));
        }
        if let Some(n) = self.max_downloads {
            ensure!(n >= 1, "--max-downloads must be at least 1");
            return Ok(Some(n));
        }
        Ok(None)
    }
    pub(crate) fn effective_ttl_minutes(&self) -> Result<Option<u32>> {
        if let Some(raw) = &self.expires {
            return parse_expiry_minutes(raw).map(Some);
        }
        ensure!(self.ttl_minutes != Some(0), "expiry must be positive");
        Ok(self.ttl_minutes)
    }
    fn show_qr(&self) -> bool {
        !self.no_qr && (self.qr || ui::interactive())
    }
    fn announce(&self, link: &str, sent: &Sent, background: bool) -> Result<()> {
        share::link(link, !self.no_clipboard, self.show_qr())?;
        let length = sent
            .ttl_minutes
            .map_or("for as long as your plan allows".into(), |m| {
                format!("for {}", ui::minutes(m))
            });
        let downloads = match sent.max_downloads {
            Some(1) => ", one download".into(),
            Some(buraq_protocol::UNLIMITED_DOWNLOADS) => ", with no download limit".into(),
            Some(n) => format!(", up to {n} downloads"),
            None => String::new(),
        };
        ui::note(format!("Works {length}{downloads}."));
        if !sent.delivered.is_empty() {
            inbox::receipts(&sent.delivered);
        }
        if sent.locked && !sent.delivered.is_empty() && self.include_passphrase {
            ui::note(
                "Inbox recipients open it without the passphrase. Anyone else with the link still needs it.",
            );
        } else if sent.locked {
            ui::note("Share the passphrase some other way than the link.");
        }
        if background {
            ui::note(format!(
                "Uploading in the background. {} shows progress.",
                ui::strong("buraq list")
            ));
        }
        let guard = if sent.id.starts_with('-') { "-- " } else { "" };
        ui::note(format!(
            "Changed your mind? {}",
            ui::strong(format!("buraq burn {guard}{}", sent.id))
        ));
        if ui::interactive() {
            ui::blank();
        }
        Ok(())
    }
}

pub(crate) fn parse_expiry_minutes(raw: &str) -> Result<u32> {
    let s = raw.trim();
    ensure!(!s.is_empty(), "empty expiry duration");
    if s.bytes().all(|b| b.is_ascii_digit()) {
        let mins: u32 = s.parse().context("invalid expiry duration")?;
        ensure!(mins > 0, "expiry must be positive");
        return Ok(mins);
    }
    let mut total: u32 = 0;
    let mut chars = s.chars().peekable();
    let mut saw_part = false;
    while chars.peek().is_some() {
        let mut digits = String::new();
        while let Some(&c) = chars.peek() {
            if c.is_ascii_digit() {
                digits.push(c);
                chars.next();
            } else {
                break;
            }
        }
        ensure!(
            !digits.is_empty(),
            "invalid expiry duration {raw:?} (expected e.g. 10m, 1h30m, 2d)"
        );
        let value: u32 = digits.parse().context("expiry duration overflow")?;
        let unit = chars
            .next()
            .context("missing duration unit (use m, h, or d)")?
            .to_ascii_lowercase();
        let mult: u32 = match unit {
            'm' => 1,
            'h' => 60,
            'd' => 1_440,
            _ => bail!("unsupported duration unit {unit:?} (use m, h, or d)"),
        };
        let part = value
            .checked_mul(mult)
            .context("expiry duration overflow")?;
        total = total
            .checked_add(part)
            .context("expiry duration overflow")?;
        saw_part = true;
    }
    ensure!(saw_part, "invalid expiry duration");
    ensure!(total > 0, "expiry must be positive");
    Ok(total)
}
/// A passphrase from the environment, the keyboard, or made here.
fn new_passphrase() -> Result<Zeroizing<Vec<u8>>> {
    if let Ok(given) = env::var("BURAQ_PASSPHRASE") {
        ensure!(!given.is_empty(), "BURAQ_PASSPHRASE is empty");
        return Ok(Zeroizing::new(given.into_bytes()));
    }
    let typed = Zeroizing::new(rpassword::prompt_password(
        "  Passphrase (Enter to make a strong one): ",
    )?);
    if typed.is_empty() {
        let made = made_passphrase()?;
        ui::row("passphrase", ui::amber(made.as_str()));
        ui::note("This is the only time it is shown.");
        return Ok(Zeroizing::new(made.as_bytes().to_vec()));
    }
    let again = Zeroizing::new(rpassword::prompt_password("  Once more: ")?);
    ensure!(*typed == *again, "those two did not match");
    Ok(Zeroizing::new(typed.as_bytes().to_vec()))
}
/// Twenty characters with no look-alikes, 100 random bits.
fn made_passphrase() -> Result<Zeroizing<String>> {
    const READABLE: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
    let mut bytes = Zeroizing::new([0u8; 20]);
    OsRng
        .try_fill_bytes(bytes.as_mut())
        .map_err(|_| anyhow::anyhow!("randomness unavailable"))?;
    let mut text = Zeroizing::new(String::with_capacity(23));
    for (i, byte) in bytes.iter().enumerate() {
        if i > 0 && i % 5 == 0 {
            text.push('-');
        }
        text.push(READABLE[usize::from(byte & 31)] as char);
    }
    Ok(text)
}

const WORKER: &str = "BURAQ_INTERNAL_UPLOAD_WORKER";

/// Hands the upload to a process that outlives this terminal. It reports on stdout, one line
/// each: INVITE, then LINK with its DETAILS, or ERROR.
fn detach(state: &StateDir, args: &SendArgs, pass: Option<&[u8]>) -> Result<()> {
    let log = state.0.join("uploads.log");
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut cmd = Command::new(env::current_exe()?);
    cmd.args(env::args_os().skip(1))
        .env(WORKER, "1")
        .env_remove("BURAQ_PASSPHRASE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(opts.open(&log)?);
    #[cfg(windows)]
    let mut child = {
        use std::os::windows::process::CommandExt;
        // A console of its own that nobody sees, so closing this window or pressing Ctrl+C
        // here does not reach it.
        const DETACHED: u32 = 0x0800_0000 | 0x0000_0200; // CREATE_NO_WINDOW, CREATE_NEW_PROCESS_GROUP
        // Terminals and SSH sessions that close every process in their job when they end.
        const OUT_OF_JOB: u32 = 0x0100_0000; // CREATE_BREAKAWAY_FROM_JOB
        match cmd.creation_flags(DETACHED | OUT_OF_JOB).spawn() {
            // The job does not allow leaving it. Stay, and end with it.
            Err(e) if e.raw_os_error() == Some(5) => cmd.creation_flags(DETACHED).spawn()?,
            other => other?,
        }
    };
    #[cfg(not(windows))]
    let mut child = cmd.spawn()?;
    if let Some(mut stdin) = child.stdin.take()
        && let Some(secret) = pass
        && let Err(e) = stdin.write_all(secret)
        && e.kind() != io::ErrorKind::BrokenPipe
    {
        return Err(e.into());
    }
    let mut output = io::BufReader::new(child.stdout.take().context("missing worker output")?);
    let mut line = Zeroizing::new(String::new());
    let mut waiting = Some(ui::Progress::spinner("Encrypting your link…"));
    let mut link = None;
    loop {
        line.clear();
        output.read_line(&mut line)?;
        let text = line.trim_end();
        if let Some(raw) = text.strip_prefix("INVITE ") {
            drop(waiting.take());
            let invitation: Invitation = serde_json::from_str(raw)?;
            waiting = Some(account::invite(&invitation)?);
        } else if let Some(raw) = text.strip_prefix("LINK_NOTICE ") {
            drop(waiting.take());
            ui::warn(raw);
            waiting = Some(ui::Progress::spinner("Preparing your link…"));
        } else if let Some(raw) = text.strip_prefix("LINK ") {
            link = Some(Zeroizing::new(raw.to_owned()));
        } else if let Some(raw) = text.strip_prefix("DETAILS ") {
            drop(waiting.take());
            let link = link.context("the uploader sent no link")?;
            let sent: Sent = serde_json::from_str(raw)?;
            return args.announce(&link, &sent, true);
        } else if let Some(raw) = text.strip_prefix("ERROR ") {
            drop(waiting.take());
            let _ = child.wait();
            let report: serde_json::Value = serde_json::from_str(raw)?;
            let message = report["message"].as_str().unwrap_or("the upload failed");
            match report["hint"].as_str() {
                Some(hint) => return Err(http::hinted(message, hint)),
                None => bail!("{message}"),
            }
        } else if line.is_empty() {
            drop(waiting.take());
            let _ = child.wait();
            return Err(http::hinted(
                "the uploader stopped early",
                format!("Details are in {}", log.display()),
            ));
        }
    }
}

fn send(args: SendArgs) -> Result<()> {
    args.effective_ttl_minutes()?;
    args.effective_max_downloads()?;
    for path in &args.files {
        if !path.try_exists().unwrap_or(false) && path.symlink_metadata().is_err() {
            return Err(http::hinted(
                format!("there is no {}", path.display()),
                "Check the spelling, or drag the file onto the terminal.",
            ));
        }
    }
    if args.nearby {
        return nearby::send(&args);
    }
    let worker = env::var_os(WORKER).is_some();
    #[cfg(unix)]
    if worker {
        // Leave the terminal's session, so closing it or losing SSH doesn't end the upload.
        let _ = rustix::process::setsid();
    }
    let state = StateDir::open()?;
    let pass = if !args.passphrase {
        None
    } else if worker {
        let mut bytes = Zeroizing::new(Vec::new());
        io::stdin().read_to_end(&mut bytes)?;
        ensure!(!bytes.is_empty(), "missing worker passphrase");
        Some(bytes)
    } else {
        Some(new_passphrase()?)
    };
    if !args.wait && !worker {
        return detach(&state, &args, pass.as_ref().map(|p| p.as_slice()));
    }
    let api = args.target.api()?;
    let mut published = false;
    let result = upload::run(&api, &args, pass.as_ref(), &state, |link, sent| {
        published = true;
        if worker {
            let mut out = io::stdout().lock();
            writeln!(out, "LINK {link}")?;
            writeln!(out, "DETAILS {}", serde_json::to_string(sent)?)?;
            out.flush()?;
            return Ok(());
        }
        args.announce(link, sent, false)
    });
    if worker
        && !published
        && let Err(error) = &result
    {
        let report = json!({ "message": format!("{error:#}"), "hint": http::hint(error) });
        println!("ERROR {report}");
    }
    result
}

fn hello(state: &StateDir) -> Result<()> {
    ui::title("Buraq");
    ui::line("Send files of any kind, end-to-end encrypted, with one link.");
    ui::blank();
    for (command, what) in [
        ("buraq send <file>", "share a file or folder"),
        ("buraq receive <link>", "save what someone sent you"),
        (
            "buraq send --nearby",
            "hand it over on this network, even offline",
        ),
        ("buraq list", "see your open links"),
        ("buraq help", "everything else"),
    ] {
        ui::line(format!(
            "{} {}",
            ui::amber(format!("{command:<22}")),
            ui::dim(what)
        ));
    }
    ui::blank();
    let origin = http::origin(&env::var("BURAQ_SERVER").unwrap_or_else(|_| DEFAULT_SERVER.into()))?;
    if account::token(state, &origin)?.is_none() {
        ui::note(format!(
            "No account needed. Use {} to sign in.",
            ui::strong("buraq login")
        ));
        ui::blank();
    }
    Ok(())
}

/// A pasted link without the quotes around it. Windows' cmd passes single quotes through.
pub fn unquoted(text: &str) -> &str {
    let text = text.trim();
    ['\'', '"']
        .into_iter()
        .find_map(|quote| text.strip_prefix(quote)?.strip_suffix(quote))
        .map_or(text, str::trim)
}

fn run(command: Option<Commands>) -> Result<()> {
    let Some(command) = command else {
        return hello(&StateDir::open()?);
    };
    match command {
        Commands::Inbox {
            action,
            json,
            target,
        } => inbox::run(&target.api()?, &StateDir::open()?, action, json),
        Commands::Devices { action, target } => {
            inbox::devices(&target.api()?, &StateDir::open()?, action)
        }
        Commands::Deliver {
            link,
            to,
            include_new_devices,
            target,
        } => inbox::deliver(
            &target.api()?,
            &StateDir::open()?,
            &link,
            &to,
            include_new_devices,
        ),
        Commands::Verify { args, target } => {
            let api = target.api()?;
            let state = StateDir::open()?;
            let token = inbox::signed_in(&api, &state)?;
            inbox::verify_contact(&api, &state, &token, args)
        }
        Commands::Send(args) => send(args),
        Commands::Receive {
            link,
            output,
            no_nearby,
        } => {
            let mut s = Zeroizing::new(link.join(" "));
            if s.is_empty() && ui::can_ask() {
                *s = ui::ask("Paste the link or type the code:")?;
            } else if s.is_empty() {
                io::stdin().lock().read_line(&mut s)?;
            }
            let link = unquoted(&s);
            if link.is_empty() {
                return Err(http::hinted(
                    "there is no link to open",
                    "Try: buraq receive \"<link>\"",
                ));
            }
            if nearby::is_code(link) {
                return nearby::receive(link, output);
            }
            download::run(link, output, !no_nearby)
        }
        Commands::List { unlock } => manage::list(&StateDir::open()?, unlock),
        Commands::LinksLock { disable } => manage::links_lock(&StateDir::open()?, disable),
        Commands::Resume {
            transfer_id,
            target,
        } => {
            let state = StateDir::open()?;
            let id = manage::transfer_id(&transfer_id)?;
            let origin = match state.load(&id)? {
                Some(record) => http::origin(&record.origin)?,
                None => http::origin(&target.server)?,
            };
            upload::resume(&http::Api::new(origin)?, &id, &state)
        }
        Commands::Burn {
            transfer_id,
            target,
        } => manage::burn(&StateDir::open()?, &transfer_id, &target.server),
        Commands::Login {
            target,
            no_browser,
            with_token,
        } => account::login(&target.api()?, &StateDir::open()?, no_browser, with_token),
        Commands::Approve { code, target, yes } => {
            account::approve(&target.api()?, &StateDir::open()?, &code, yes)
        }
        Commands::Token { target, no_browser } => account::issue(&target.api()?, no_browser),
        Commands::Logout(target) => account::logout(&target.api()?, &StateDir::open()?),
        Commands::Whoami(target) => account::whoami(&target.api()?, &StateDir::open()?),
        Commands::Doctor(target) => manage::doctor(&target.api()?, &StateDir::open()?),
        Commands::Update { check, yes, target } => {
            update::run(&target.server, &update::Args { check, yes })
        }
        Commands::Completions { shell } => {
            clap_complete::generate(shell, &mut Cli::command(), "buraq", &mut io::stdout());
            Ok(())
        }
    }
}
fn main() -> ExitCode {
    buraq_client::http::identify(buraq_protocol::App::Cli, env!("CARGO_PKG_VERSION"));
    update::tidy();
    let command = Cli::parse().command;
    // The once-a-day look for a new version, for people at a terminal. Not while updating,
    // printing completions, or uploading in the background.
    let quiet = matches!(
        command,
        Some(Commands::Update { .. } | Commands::Completions { .. })
    ) || env::var_os(WORKER).is_some();
    let check = (!quiet).then(|| {
        update::background(env::var("BURAQ_SERVER").unwrap_or_else(|_| DEFAULT_SERVER.into()))
    });
    match run(command) {
        Ok(()) => {
            if let Some(check) = check {
                update::remind(check);
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            let message: Vec<String> = error.chain().map(ToString::to_string).collect();
            ui::problem(&message.join("\n"), http::hint(&error).as_deref());
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_well_formed_and_passphrases_are_strong() {
        Cli::command().debug_assert();
        let made = made_passphrase().unwrap();
        assert_eq!(made.len(), 23);
        assert_ne!(*made, *made_passphrase().unwrap());
    }

    #[test]
    fn pasted_links_lose_their_quotes() {
        assert_eq!(
            unquoted("  'https://s.example/t/a#k'\r\n"),
            "https://s.example/t/a#k"
        );
        assert_eq!(
            unquoted("\"https://s.example/t/a#k\""),
            "https://s.example/t/a#k"
        );
        assert_eq!(
            unquoted("https://s.example/t/a#k"),
            "https://s.example/t/a#k"
        );
        assert_eq!(unquoted("'half"), "'half");
        assert_eq!(unquoted("''"), "");
    }

    #[test]
    fn parses_expiry_durations_with_minute_precision() {
        assert_eq!(parse_expiry_minutes("1m").unwrap(), 1);
        assert_eq!(parse_expiry_minutes("10m").unwrap(), 10);
        assert_eq!(parse_expiry_minutes("1h").unwrap(), 60);
        assert_eq!(parse_expiry_minutes("1h30m").unwrap(), 90);
        assert_eq!(parse_expiry_minutes("2d").unwrap(), 2_880);
        assert_eq!(parse_expiry_minutes("1d2h15m").unwrap(), 1_575);
        assert_eq!(parse_expiry_minutes("60D").unwrap(), 86_400);
        for bad in ["", "0", "0m", "30s", "1w", "abc", "1h30"] {
            assert!(
                parse_expiry_minutes(bad).is_err(),
                "expected err for {bad:?}"
            );
        }
    }
}
