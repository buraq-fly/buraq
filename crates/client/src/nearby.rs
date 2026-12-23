// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Nearby: a transfer straight from one Buraq app to another on the same network. Nothing goes
//! through a server, so it works without internet and has no size limit.
//!
//! The two sides find each other with a short UDP question on the local network ("who has
//! this tag?") and talk over one TCP connection. The tag is random to anyone without the key
//! (see `buraq_crypto_core::nearby`), and nothing else is announced: no name, no file, no
//! account. Every app asks; an app also answers when it may listen. Windows asks before letting
//! an app take connections, so a Windows sender never listens and a Windows receiver listens
//! only when nobody answered it, and a send between two Windows computers asks once, on the
//! receiving one.
//!
//! After the handshake the sender offers the file (its name, size and kind, sealed), the
//! receiver accepts, and the file follows in the frames links use, under keys for this
//! session alone. The receiver checks every frame and saves nothing unless the whole file
//! arrived.

use crate::{Cancel, Progress, http::hinted, payload::Payload};
use anyhow::{Context, Result, anyhow, bail, ensure};
use buraq_crypto_core::nearby::{self as crypto, CONFIRM_BYTES, HELLO_BYTES, REPLY_BYTES, Session};
pub use buraq_crypto_core::nearby::{
    Code, CodeError, NearbyKey, Party, Role, SenderSecret, looks_like_code,
};
use buraq_protocol::{PayloadType, TAG_BYTES, frame_count, received_filename};
use rand_core::OsRng;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use socket2::{Domain, Protocol, SockRef, Socket, Type};
use std::{
    collections::{HashMap, HashSet},
    io::{self, Read, Write},
    net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream, UdpSocket},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

/// The UDP port both sides ask and answer on.
pub const PORT: u16 = 46682;
/// An administratively scoped group: it stays inside the local network.
const GROUP: Ipv4Addr = Ipv4Addr::new(239, 255, 66, 82);
const QUERY: [u8; 4] = *b"BRQ?";
const ANSWER: [u8; 4] = *b"BRQ!";
const PACKET: usize = 4 + 1 + 1 + 16 + 2;
const MAX_MESSAGE: usize = 64 * 1024;
const HANDSHAKE: Duration = Duration::from_secs(5);
/// How long a sender waits for a receiver to choose where to save.
const DECIDING: Duration = Duration::from_secs(15 * 60);
/// A transfer that moves nothing for this long has stopped.
const STALLED: Duration = Duration::from_secs(30);
const TICK: Duration = Duration::from_millis(40);
/// Receivers served at once. Only someone who proved they hold the key takes one of these.
const MAX_SESSIONS: usize = 8;
/// Connections that have not proved anything yet. Anyone on the network can open one, so they
/// are counted apart from real transfers, and when there are too many the oldest from the
/// busiest address goes first. A real handshake takes milliseconds and gets through.
const MAX_CALLERS: usize = 32;
/// Connections this side opens at once to apps that answered, in all and to one address.
const MAX_DIALS: usize = 16;
const MAX_DIALS_PER_ADDRESS: usize = 4;
/// Packets and connections handled per turn, so a flood cannot hold the loop.
const PER_TURN: usize = 256;
/// How long a Windows receiver waits for an answer before it listens too.
const WINDOWS_LISTEN_AFTER: Duration = Duration::from_millis(2500);

const NOT_FOUND: &str = "Couldn’t find it on this network.";
const NOT_FOUND_HINT: &str = "Check that both computers are on the same Wi-Fi and the sender’s Buraq is still open. Guest Wi-Fi often keeps devices apart.";

/// What a sender offers: enough to show the receiver before anything is saved.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Offer {
    pub name: String,
    pub size: u64,
    /// Several files or a folder, packed as one ZIP.
    pub archive: bool,
    pub files: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Reply {
    Accept,
    Decline,
}

#[derive(Serialize, Deserialize)]
struct Received {
    ok: bool,
}

/// A new random code for a send.
pub fn new_code() -> Result<Code> {
    Ok(Code::generate(&mut OsRng)?)
}

/// Whether this computer is on a network a nearby transfer could use.
pub fn available() -> bool {
    !interfaces().is_empty()
}

/// One active local IPv4 interface for Nearby discovery.
#[derive(Clone, Debug)]
pub struct NetInterface {
    pub ip: Ipv4Addr,
    pub broadcast: Option<Ipv4Addr>,
}

type InterfacesProvider = Box<dyn Fn() -> Vec<NetInterface> + Send + Sync>;
type MulticastLockHook = Box<dyn Fn(bool) + Send + Sync>;

static INTERFACES_PROVIDER: std::sync::OnceLock<InterfacesProvider> = std::sync::OnceLock::new();
static MULTICAST_LOCK_HOOK: std::sync::OnceLock<MulticastLockHook> = std::sync::OnceLock::new();
static MULTICAST_HOLDERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Registers a platform IPv4 interface provider (used on Android where SELinux restricts netlink).
pub fn register_interfaces_provider(
    provider: impl Fn() -> Vec<NetInterface> + Send + Sync + 'static,
) {
    let _ = INTERFACES_PROVIDER.set(Box::new(provider));
}

/// Registers a callback invoked with `true` while Nearby discovery needs multicast reception
/// (acquires `WifiManager.MulticastLock` on Android) and `false` once all sessions end.
pub fn register_multicast_lock(hook: impl Fn(bool) + Send + Sync + 'static) {
    let _ = MULTICAST_LOCK_HOOK.set(Box::new(hook));
}

struct MulticastGuard;
impl MulticastGuard {
    fn acquire() -> Self {
        if MULTICAST_HOLDERS.fetch_add(1, Ordering::SeqCst) == 0
            && let Some(hook) = MULTICAST_LOCK_HOOK.get()
        {
            hook(true);
        }
        Self
    }
}
impl Drop for MulticastGuard {
    fn drop(&mut self) {
        if MULTICAST_HOLDERS.fetch_sub(1, Ordering::SeqCst) == 1
            && let Some(hook) = MULTICAST_LOCK_HOOK.get()
        {
            hook(false);
        }
    }
}

fn interfaces() -> Vec<NetInterface> {
    if let Some(provider) = INTERFACES_PROVIDER.get() {
        let custom = provider();
        if !custom.is_empty() {
            return custom;
        }
    }
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback() && i.is_oper_up())
        .filter_map(|i| match i.addr {
            if_addrs::IfAddr::V4(v4) => Some(NetInterface {
                ip: v4.ip,
                broadcast: v4.broadcast,
            }),
            _ => None,
        })
        .collect()
}

fn packet(kind: [u8; 4], role: Role, tag: &[u8; 16], port: u16) -> [u8; PACKET] {
    let mut out = [0; PACKET];
    out[..4].copy_from_slice(&kind);
    out[4] = crypto::VERSION;
    out[5] = role.byte();
    out[6..22].copy_from_slice(tag);
    out[22..].copy_from_slice(&port.to_be_bytes());
    out
}

fn read_packet(bytes: &[u8]) -> Option<([u8; 4], Role, [u8; 16], u16)> {
    if bytes.len() != PACKET || bytes[4] != crypto::VERSION {
        return None;
    }
    Some((
        bytes[..4].try_into().ok()?,
        Role::from_byte(bytes[5])?,
        bytes[6..22].try_into().ok()?,
        u16::from_be_bytes([bytes[22], bytes[23]]),
    ))
}

/// Answers questions for our tags on [`PORT`].
fn answering_socket() -> io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    // Several Buraq apps on one computer (or a sender and receiver testing on one) share it.
    #[cfg(unix)]
    socket.set_reuse_port(true)?;
    socket.bind(&SocketAddr::from((Ipv4Addr::UNSPECIFIED, PORT)).into())?;
    let mut joined = false;
    for interface in interfaces() {
        joined |= socket.join_multicast_v4(&GROUP, &interface.ip).is_ok();
    }
    if !joined {
        let _ = socket.join_multicast_v4(&GROUP, &Ipv4Addr::UNSPECIFIED);
    }
    socket.set_nonblocking(true)?;
    Ok(socket.into())
}

/// Asks the network who has a tag, and hears the answers.
struct Asker {
    socket: UdpSocket,
    _multicast: MulticastGuard,
}
impl Asker {
    fn new() -> io::Result<Self> {
        let multicast = MulticastGuard::acquire();
        let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))?;
        socket.set_broadcast(true)?;
        socket.set_nonblocking(true)?;
        Ok(Self {
            socket,
            _multicast: multicast,
        })
    }

    fn ask(&self, tags: &[[u8; 16]], role: Role) {
        let target = SocketAddr::from((GROUP, PORT));
        let interfaces = interfaces();
        for tag in tags {
            let question = packet(QUERY, role, tag, 0);
            // Out of every network this computer is on, as multicast and as broadcast: some
            // Wi-Fi drops one or the other.
            for interface in &interfaces {
                if SockRef::from(&self.socket)
                    .set_multicast_if_v4(&interface.ip)
                    .is_ok()
                {
                    let _ = self.socket.send_to(&question, target);
                }
                if let Some(broadcast) = interface.broadcast {
                    let _ = self.socket.send_to(&question, (broadcast, PORT));
                }
            }
            // And this computer itself.
            let _ = self.socket.send_to(&question, (Ipv4Addr::LOCALHOST, PORT));
        }
    }

    /// Answers so far from apps of the other role: where to connect and for which tag.
    fn answers(&self, role: Role) -> Vec<(SocketAddr, [u8; 16])> {
        let mut found = Vec::new();
        let mut buf = [0u8; 64];
        for _ in 0..PER_TURN {
            let Ok((n, from)) = self.socket.recv_from(&mut buf) else {
                break;
            };
            if let Some((kind, from_role, tag, port)) = read_packet(&buf[..n])
                && kind == ANSWER
                && from_role == role.other()
                && port != 0
            {
                found.push((SocketAddr::new(from.ip(), port), tag));
            }
        }
        found
    }
}

/// Answers questions for `tags` while this side listens on `port`. Cheap: no state per asker.
fn answer_questions(socket: &UdpSocket, tags: &[[u8; 16]], role: Role, port: u16) {
    let mut buf = [0u8; 64];
    let mut sent = 0;
    for _ in 0..PER_TURN {
        let Ok((n, from)) = socket.recv_from(&mut buf) else {
            break;
        };
        let Some((kind, from_role, tag, _)) = read_packet(&buf[..n]) else {
            continue;
        };
        if kind == QUERY && from_role == role.other() && tags.contains(&tag) && sent < 64 {
            let _ = socket.send_to(&packet(ANSWER, role, &tag, port), from);
            sent += 1;
        }
    }
}

fn listener() -> io::Result<TcpListener> {
    let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0))?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

fn read_exact_by(
    stream: &mut TcpStream,
    buf: &mut [u8],
    deadline: Instant,
    stop: &dyn Fn() -> bool,
) -> Result<()> {
    let mut filled = 0;
    while filled < buf.len() {
        if stop() {
            bail!("stopped");
        }
        let left = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(|| anyhow!("the other computer stopped answering"))?;
        stream.set_read_timeout(Some(left.min(Duration::from_millis(500))))?;
        match stream.read(&mut buf[filled..]) {
            Ok(0) => bail!("the other computer closed the connection"),
            Ok(n) => filled += n,
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) => {}
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

fn never() -> bool {
    false
}

fn handshake_as_connector(stream: &mut TcpStream, party: &Party) -> Result<Session> {
    let deadline = Instant::now() + HANDSHAKE;
    let (connecting, hello) = crypto::connect(party.clone(), &mut OsRng)?;
    stream.write_all(&hello)?;
    let mut reply = [0u8; REPLY_BYTES];
    read_exact_by(stream, &mut reply, deadline, &never)?;
    let (session, confirm) = connecting.finish(&reply)?;
    stream.write_all(&confirm)?;
    Ok(session)
}

fn handshake_as_acceptor(stream: &mut TcpStream, parties: &[Party]) -> Result<Session> {
    let deadline = Instant::now() + HANDSHAKE;
    let mut hello = [0u8; HELLO_BYTES];
    read_exact_by(stream, &mut hello, deadline, &never)?;
    let tag = crypto::hello_tag(&hello);
    let party = parties
        .iter()
        .find(|p| p.tag() == tag)
        .ok_or_else(|| anyhow!("not ours"))?;
    let (accepting, reply) = crypto::accept(party, &hello, &mut OsRng)?;
    stream.write_all(&reply)?;
    let mut confirm = [0u8; CONFIRM_BYTES];
    read_exact_by(stream, &mut confirm, deadline, &never)?;
    Ok(accepting.finish(&confirm)?)
}

fn send_message(
    stream: &mut TcpStream,
    session: &mut Session,
    message: &impl Serialize,
) -> Result<()> {
    let sealed = session.seal(&serde_json::to_vec(message)?)?;
    stream.write_all(&(sealed.len() as u32).to_be_bytes())?;
    stream.write_all(&sealed)?;
    Ok(())
}

fn read_message<T: DeserializeOwned>(
    stream: &mut TcpStream,
    session: &mut Session,
    deadline: Instant,
    stop: &dyn Fn() -> bool,
) -> Result<T> {
    let mut len = [0u8; 4];
    read_exact_by(stream, &mut len, deadline, stop)?;
    let len = u32::from_be_bytes(len) as usize;
    ensure!(len <= MAX_MESSAGE, "message too large");
    let mut sealed = vec![0u8; len];
    read_exact_by(stream, &mut sealed, deadline, stop)?;
    Ok(serde_json::from_slice(&session.open(&sealed)?)?)
}

fn prepare(stream: &TcpStream) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_nodelay(true)?;
    stream.set_write_timeout(Some(STALLED))
}

/// A connection whose other end has not proved itself yet.
struct Caller {
    id: u64,
    address: IpAddr,
    dialed: bool,
    /// Missing while a connection is still being opened.
    stream: Option<TcpStream>,
}

/// Every [`Caller`] of one share or search, oldest first.
#[derive(Default)]
struct Callers {
    next: u64,
    waiting: Vec<Caller>,
}
impl Callers {
    fn add(&mut self, address: IpAddr, dialed: bool, stream: Option<TcpStream>) -> u64 {
        self.next += 1;
        self.waiting.push(Caller {
            id: self.next,
            address,
            dialed,
            stream,
        });
        self.next
    }

    /// Takes in a connection someone opened to us, making room when there are too many.
    fn accept(&mut self, stream: &TcpStream) -> Option<u64> {
        let address = stream.peer_addr().ok()?.ip();
        let accepted = || self.waiting.iter().filter(|c| !c.dialed);
        if accepted().count() >= MAX_CALLERS {
            let from = |address| accepted().filter(|c| c.address == address).count();
            let busiest = accepted().map(|c| from(c.address)).max()?;
            let oldest = self
                .waiting
                .iter()
                .position(|c| !c.dialed && from(c.address) == busiest)?;
            hang_up(&self.waiting.remove(oldest));
        }
        let stream = stream.try_clone().ok()?;
        Some(self.add(address, false, Some(stream)))
    }

    /// Reserves a place for a connection we are about to open. `None` when there are too many.
    fn dial(&mut self, address: IpAddr) -> Option<u64> {
        let dialed = || self.waiting.iter().filter(|c| c.dialed);
        let room = dialed().count() < MAX_DIALS
            && dialed().filter(|c| c.address == address).count() < MAX_DIALS_PER_ADDRESS;
        room.then(|| self.add(address, true, None))
    }

    fn connected(&mut self, id: u64, stream: &TcpStream) -> Result<()> {
        let caller = self.waiting.iter_mut().find(|c| c.id == id);
        caller.context("hung up")?.stream = Some(stream.try_clone()?);
        Ok(())
    }

    /// Takes a caller out: it proved itself or it is done. `None` when it was hung up on.
    fn take(&mut self, id: u64) -> Option<Caller> {
        let at = self.waiting.iter().position(|c| c.id == id)?;
        Some(self.waiting.remove(at))
    }

    fn hang_up_all(&mut self) {
        self.waiting.drain(..).for_each(|c| hang_up(&c));
    }
}

fn hang_up(caller: &Caller) {
    if let Some(stream) = &caller.stream {
        let _ = stream.shutdown(Shutdown::Both);
    }
}

// ---------------------------------------------------------------------------------------------
// Sending

/// What a sender serves. [`Payload`] is one; tests use bytes.
pub trait Source: Send + Sync {
    fn offer(&self) -> Offer;
    /// Writes the whole file, exactly [`Offer::size`] bytes.
    fn write_to(&self, out: &mut dyn Write) -> Result<()>;
}

impl Source for Payload {
    fn offer(&self) -> Offer {
        Offer {
            name: self.metadata.display_name.clone(),
            size: self.metadata.total_plaintext_size,
            archive: matches!(self.metadata.payload_type, PayloadType::ZipStream),
            files: self.files() as u64,
        }
    }
    fn write_to(&self, mut out: &mut dyn Write) -> Result<()> {
        Payload::write_to(self, &mut out)
    }
}

/// What a sender of a link needs to serve it nearby: the link's key and the sender's own.
#[derive(Clone)]
pub struct LinkSender {
    pub key: NearbyKey,
    pub secret: Arc<SenderSecret>,
}
impl LinkSender {
    pub fn party(&self) -> Party {
        Party::sender(self.key.clone(), Some(self.secret.clone()))
    }
}

/// The sender a receiver of a link expects, from the link's sealed details. `None` when the
/// sender's app does not serve nearby.
pub fn link_receiver(opened: &buraq_crypto_core::OpenedTransfer) -> Option<Party> {
    let public = opened.metadata.nearby_sender.as_deref()?;
    let mut bytes = [0u8; 32];
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    (URL_SAFE_NO_PAD.decode_slice(public, &mut bytes).ok()? == 32)
        .then(|| Party::receiver(opened.nearby_key(), Some(bytes)))
}

/// Who is fetching from a share right now, and how many have finished.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Serialize)]
pub struct Status {
    pub receiving: u32,
    pub received: u32,
}

struct Shared {
    stop: AtomicBool,
    status: Mutex<Status>,
    watch: Box<dyn Fn(Status) + Send + Sync>,
    deadline: Option<(u64, Option<Instant>)>,
    connections: Mutex<Connections>,
}

#[derive(Default)]
struct Connections {
    callers: Callers,
    /// Receivers that proved themselves, at most [`MAX_SESSIONS`].
    sessions: HashMap<u64, TcpStream>,
}
impl Shared {
    fn update(&self, change: impl FnOnce(&mut Status)) {
        let status = {
            let mut status = self.status.lock().expect("nearby status");
            change(&mut status);
            *status
        };
        (self.watch)(status);
    }
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire)
            || self.deadline.is_some_and(|(unix, monotonic)| {
                crate::state::now() >= unix || monotonic.is_some_and(|at| Instant::now() >= at)
            })
    }

    fn halt(&self) {
        self.stop.store(true, Ordering::Release);
        let mut connections = self.connections.lock().expect("nearby connections");
        connections.callers.hang_up_all();
        for stream in connections.sessions.values() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }

    fn connected(&self, id: u64, stream: &TcpStream) -> Result<()> {
        let mut connections = self.connections.lock().expect("nearby connections");
        ensure!(!self.stopped(), "nearby share ended");
        connections.callers.connected(id, stream)
    }

    /// Gives a caller that proved itself one of the places for real transfers.
    fn proved(&self, id: u64) -> Result<()> {
        let mut connections = self.connections.lock().expect("nearby connections");
        ensure!(!self.stopped(), "nearby share ended");
        let caller = connections.callers.take(id).context("hung up")?;
        ensure!(
            connections.sessions.len() < MAX_SESSIONS,
            "too many receivers at once"
        );
        let stream = caller.stream.context("not connected")?;
        connections.sessions.insert(id, stream);
        Ok(())
    }

    fn done(&self, id: u64) {
        let mut connections = self.connections.lock().expect("nearby connections");
        connections.callers.take(id);
        connections.sessions.remove(&id);
    }
}

/// A file served to the network until stopped or dropped. Answers for every sender given: a
/// link's, a code's, or both.
pub struct Share {
    shared: Arc<Shared>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Share {
    pub fn start(
        parties: Vec<Party>,
        source: Arc<dyn Source>,
        watch: impl Fn(Status) + Send + Sync + 'static,
    ) -> Result<Self> {
        Self::start_until(parties, source, None, watch)
    }

    pub fn start_until(
        parties: Vec<Party>,
        source: Arc<dyn Source>,
        expires_unix: Option<u64>,
        watch: impl Fn(Status) + Send + Sync + 'static,
    ) -> Result<Self> {
        ensure!(
            !parties.is_empty() && parties.iter().all(|p| p.role() == Role::Sender),
            "nothing to share nearby"
        );
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            status: Mutex::new(Status::default()),
            watch: Box::new(watch),
            deadline: expires_unix.map(|unix| {
                (
                    unix,
                    Instant::now().checked_add(Duration::from_secs(
                        unix.saturating_sub(crate::state::now()),
                    )),
                )
            }),
            connections: Mutex::default(),
        });
        ensure!(!shared.stopped(), "nearby share ended");
        let asker = Asker::new().context("starting nearby")?;
        // Windows asks the person before an app may take connections: its senders only ask.
        let listening = if cfg!(windows) {
            None
        } else {
            listener().ok().and_then(|l| {
                let port = l.local_addr().ok()?.port();
                Some((l, answering_socket().ok(), port))
            })
        };
        let parties: Arc<[Party]> = parties.into();
        let thread = {
            let shared = shared.clone();
            thread::Builder::new()
                .name("nearby-share".into())
                .spawn(move || serve_loop(shared, parties, source, asker, listening))?
        };
        Ok(Self {
            shared,
            thread: Some(thread),
        })
    }

    pub fn status(&self) -> Status {
        *self.shared.status.lock().expect("nearby status")
    }

    /// Stops answering and ends transfers in progress.
    pub fn stop(&mut self) {
        self.shared.halt();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}
impl Drop for Share {
    fn drop(&mut self) {
        self.stop();
    }
}

fn serve_loop(
    shared: Arc<Shared>,
    keys: Arc<[Party]>,
    source: Arc<dyn Source>,
    asker: Asker,
    listening: Option<(TcpListener, Option<UdpSocket>, u16)>,
) {
    let tags: Vec<[u8; 16]> = keys.iter().map(|k| k.tag()).collect();
    let mut last_ask: Option<Instant> = None;
    let mut tried: HashMap<SocketAddr, Instant> = HashMap::new();
    while !shared.stopped() {
        if let Some((listener, answering, port)) = &listening {
            if let Some(socket) = answering {
                answer_questions(socket, &tags, Role::Sender, *port);
            }
            for _ in 0..PER_TURN {
                let Ok((stream, _)) = listener.accept() else {
                    break;
                };
                spawn_session(&shared, &keys, &source, Connection::Accepted(stream));
            }
        }
        // Receivers that may listen answer this, so a sender that cannot listen still meets
        // them. Once a second keeps it to a trickle.
        if last_ask.is_none_or(|at| at.elapsed() >= Duration::from_secs(1)) {
            asker.ask(&tags, Role::Sender);
            last_ask = Some(Instant::now());
        }
        tried.retain(|_, at| at.elapsed() < Duration::from_secs(20));
        for (addr, tag) in asker.answers(Role::Sender) {
            if tried.contains_key(&addr) {
                continue;
            }
            if let Some(key) = keys.iter().position(|k| k.tag() == tag)
                && spawn_session(&shared, &keys, &source, Connection::Dial(addr, key))
            {
                tried.insert(addr, Instant::now());
            }
        }
        thread::sleep(TICK);
    }
    shared.halt();
}

enum Connection {
    Accepted(TcpStream),
    Dial(SocketAddr, usize),
}

fn spawn_session(
    shared: &Arc<Shared>,
    keys: &Arc<[Party]>,
    source: &Arc<dyn Source>,
    connection: Connection,
) -> bool {
    let id = {
        let mut connections = shared.connections.lock().expect("nearby connections");
        if shared.stopped() {
            return false;
        }
        match &connection {
            Connection::Accepted(stream) => connections.callers.accept(stream),
            Connection::Dial(addr, _) => connections.callers.dial(addr.ip()),
        }
    };
    let Some(id) = id else { return false };
    let mine = shared.clone();
    let (keys, source) = (keys.clone(), source.clone());
    let spawned = thread::Builder::new()
        .name("nearby-send".into())
        .spawn(move || {
            let _ = serve_one(&mine, id, &keys, &*source, connection);
            mine.done(id);
        });
    if spawned.is_err() {
        // Nothing runs, so nothing else gives the place back.
        shared.done(id);
    }
    spawned.is_ok()
}

fn serve_one(
    shared: &Shared,
    id: u64,
    parties: &[Party],
    source: &dyn Source,
    connection: Connection,
) -> Result<()> {
    ensure!(!shared.stopped(), "nearby share ended");
    let (mut stream, mut session) = match connection {
        Connection::Accepted(mut stream) => {
            prepare(&stream)?;
            let session = handshake_as_acceptor(&mut stream, parties)?;
            (stream, session)
        }
        Connection::Dial(addr, party) => {
            let mut stream = TcpStream::connect_timeout(&addr, HANDSHAKE)?;
            shared.connected(id, &stream)?;
            prepare(&stream)?;
            let session = handshake_as_connector(&mut stream, &parties[party])?;
            (stream, session)
        }
    };
    shared.proved(id)?;
    let stop = || shared.stopped();
    let offer = source.offer();
    send_message(&mut stream, &mut session, &offer)?;
    match read_message::<Reply>(&mut stream, &mut session, Instant::now() + DECIDING, &stop)? {
        Reply::Decline => return Ok(()),
        Reply::Accept => {}
    }
    ensure!(!stop(), "nearby share ended");
    shared.update(|s| s.receiving += 1);
    let result = (|| -> Result<bool> {
        let mut out = FrameWriter {
            encryptor: Some(session.encryptor(offer.size)?),
            stream: &mut stream,
            stop: &stop,
        };
        source.write_to(&mut out)?;
        out.finish()?;
        let done: Received =
            read_message(&mut stream, &mut session, Instant::now() + STALLED, &stop)?;
        Ok(done.ok)
    })();
    shared.update(|s| {
        s.receiving -= 1;
        if matches!(result, Ok(true)) {
            s.received += 1;
        }
    });
    result.map(|_| ())
}

/// Encrypts what is written into frames and sends them.
struct FrameWriter<'a> {
    encryptor: Option<buraq_crypto_core::StreamEncryptor>,
    stream: &'a mut TcpStream,
    stop: &'a dyn Fn() -> bool,
}
impl FrameWriter<'_> {
    fn finish(mut self) -> Result<()> {
        ensure!(!(self.stop)(), "nearby share ended");
        let stream = &mut *self.stream;
        self.encryptor
            .take()
            .expect("finished once")
            .finish(|frame| {
                if (self.stop)() {
                    return Err(buraq_crypto_core::Error::Sink);
                }
                stream
                    .write_all(frame)
                    .map_err(|_| buraq_crypto_core::Error::Sink)
            })?;
        stream.flush()?;
        Ok(())
    }
}
impl Write for FrameWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if (self.stop)() {
            return Err(io::Error::other("stopped"));
        }
        let stream = &mut *self.stream;
        let mut failed = None;
        self.encryptor
            .as_mut()
            .expect("not finished")
            .push(bytes, |frame| {
                if (self.stop)() {
                    return Err(buraq_crypto_core::Error::Sink);
                }
                stream.write_all(frame).map_err(|e| {
                    failed = Some(e);
                    buraq_crypto_core::Error::Sink
                })
            })
            .map_err(|e| {
                failed
                    .take()
                    .unwrap_or_else(|| io::Error::other(e.to_string()))
            })?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------------------------
// Receiving

/// A sender found on the network, offering a file. Nothing is saved until [`Incoming::save`].
pub struct Incoming {
    stream: TcpStream,
    session: Session,
    offer: Offer,
}

impl Incoming {
    pub fn offer(&self) -> &Offer {
        &self.offer
    }
    /// The name to save it under, made safe for this computer.
    pub fn file_name(&self) -> String {
        received_filename(&self.offer.name)
    }

    /// Says no, so the sender stops waiting.
    pub fn decline(mut self) {
        let _ = send_message(&mut self.stream, &mut self.session, &Reply::Decline);
    }

    /// Receives into `path`, which must not exist yet. The file appears there only once all of
    /// it has arrived and checked out.
    pub fn save(mut self, path: &Path, progress: &dyn Progress, cancel: &Cancel) -> Result<()> {
        ensure!(
            !path.try_exists()?,
            hinted(
                format!("{} already exists", path.display()),
                "Choose another name or place.",
            )
        );
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        // The same rule as for a link: nobody else on this computer may swap the file.
        let parent = std::path::absolute(parent)?;
        crate::checkpoint::check_destination(&parent)?;
        let mut file = tempfile::Builder::new()
            .prefix(".buraq-nearby-")
            .tempfile_in(&parent)
            .context("making room for the file")?;
        let size = self.offer.size;
        send_message(&mut self.stream, &mut self.session, &Reply::Accept)?;
        progress.start(size);
        progress.activity("Nearby");
        let mut decryptor = self.session.decryptor(size)?;
        let mut left = frame_count(size)
            .checked_mul(TAG_BYTES)
            .and_then(|tags| tags.checked_add(size))
            .context("the file is too large")?;
        let mut buf = vec![0u8; 256 * 1024];
        let mut done = 0u64;
        let stop = || cancel.is_cancelled();
        while left > 0 {
            let want = buf.len().min(left as usize);
            let n = read_some(&mut self.stream, &mut buf[..want], &stop)?;
            cancel.check()?;
            left -= n as u64;
            decryptor
                .push(&buf[..n], |plain| {
                    file.write_all(plain)
                        .map_err(|_| buraq_crypto_core::Error::Sink)?;
                    done += plain.len() as u64;
                    Ok(())
                })
                .map_err(|e| match e {
                    buraq_crypto_core::Error::Sink => anyhow!("could not write the file"),
                    _ => anyhow!("a piece from the other computer did not check out"),
                })?;
            progress.set(done);
        }
        decryptor
            .finish()
            .map_err(|_| anyhow!("the file arrived incomplete"))?;
        crate::download_mark::set(file.as_file(), file.path());
        file.as_file().sync_all()?;
        file.persist_noclobber(path)
            .map_err(|e| e.error)
            .context("saving the file")?;
        let _ = send_message(&mut self.stream, &mut self.session, &Received { ok: true });
        Ok(())
    }
}

fn read_some(stream: &mut TcpStream, buf: &mut [u8], stop: &dyn Fn() -> bool) -> Result<usize> {
    let since = Instant::now();
    stream.set_read_timeout(Some(Duration::from_millis(500)))?;
    loop {
        if stop() {
            return Err(crate::Cancelled.into());
        }
        match stream.read(buf) {
            Ok(0) => bail!(hinted(
                "the other computer stopped sending",
                "Ask them to keep Buraq open, then try again.",
            )),
            Ok(n) => return Ok(n),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock
                        | io::ErrorKind::TimedOut
                        | io::ErrorKind::Interrupted
                ) =>
            {
                if since.elapsed() > STALLED {
                    bail!(hinted(
                        "the other computer stopped sending",
                        "Check that both are still on the same network, then try again.",
                    ));
                }
            }
            Err(e) => return Err(e.into()),
        }
    }
}

/// Looks for the sender `party` expects on the network for up to `wait`. `None` when nobody
/// answered.
pub fn find(party: &Party, wait: Duration, cancel: &Cancel) -> Result<Option<Incoming>> {
    ensure!(
        party.role() == Role::Receiver,
        "only a receiver looks for a sender"
    );
    let started = Instant::now();
    let tag = party.tag();
    let asker = Asker::new().context("looking on this network")?;
    let (tx, rx) = mpsc::channel::<Incoming>();
    let taken = Arc::new(AtomicBool::new(false));
    let callers = Arc::new(Mutex::new(Callers::default()));
    let mut listening: Option<(TcpListener, Option<UdpSocket>, u16)> = None;
    let mut tried: HashSet<SocketAddr> = HashSet::new();
    let mut asks = 0u32;
    let mut next_ask = started;
    let found = loop {
        cancel.check()?;
        if let Ok(incoming) = rx.try_recv() {
            break Some(incoming);
        }
        if started.elapsed() >= wait {
            break None;
        }
        // A Windows receiver listens only when nobody answered, so Windows asks at most once.
        let may_listen = !cfg!(windows) || started.elapsed() >= WINDOWS_LISTEN_AFTER;
        if listening.is_none() && may_listen {
            listening = listener().ok().and_then(|l| {
                let port = l.local_addr().ok()?.port();
                Some((l, answering_socket().ok(), port))
            });
        }
        if let Some((listener, answering, port)) = &listening {
            if let Some(socket) = answering {
                answer_questions(socket, &[tag], Role::Receiver, *port);
            }
            for _ in 0..PER_TURN {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let Some(id) = callers.lock().expect("nearby callers").accept(&stream) else {
                    continue;
                };
                let (party, tx, taken) = (party.clone(), tx.clone(), taken.clone());
                let callers = callers.clone();
                thread::spawn(move || {
                    let session = prepare(&stream)
                        .map_err(Into::into)
                        .and_then(|()| handshake_as_acceptor(&mut stream, &[party]));
                    let known = callers.lock().expect("nearby callers").take(id).is_some();
                    if let Ok(session) = session
                        && known
                    {
                        hand_over(stream, session, &tx, &taken);
                    }
                });
            }
        }
        if Instant::now() >= next_ask {
            asker.ask(&[tag], Role::Receiver);
            asks += 1;
            // Quickly at first, since a sender on the same network answers within milliseconds.
            next_ask = Instant::now()
                + match asks {
                    1 => Duration::from_millis(120),
                    2 => Duration::from_millis(250),
                    3 => Duration::from_millis(400),
                    _ => Duration::from_secs(1),
                };
        }
        for (addr, _) in asker.answers(Role::Receiver) {
            if tried.contains(&addr) {
                continue;
            }
            let Some(id) = callers.lock().expect("nearby callers").dial(addr.ip()) else {
                continue;
            };
            tried.insert(addr);
            let (party, tx, taken) = (party.clone(), tx.clone(), taken.clone());
            let callers = callers.clone();
            thread::spawn(move || {
                let dialed = (|| -> Result<_> {
                    let mut stream = TcpStream::connect_timeout(&addr, HANDSHAKE)?;
                    callers
                        .lock()
                        .expect("nearby callers")
                        .connected(id, &stream)?;
                    prepare(&stream)?;
                    let session = handshake_as_connector(&mut stream, &party)?;
                    Ok((stream, session))
                })();
                let known = callers.lock().expect("nearby callers").take(id).is_some();
                if let Ok((stream, session)) = dialed
                    && known
                {
                    hand_over(stream, session, &tx, &taken);
                }
            });
        }
        thread::sleep(TICK);
    };
    // Later arrivals find `taken` set, or a closed channel, and hang up.
    taken.store(true, Ordering::Release);
    callers.lock().expect("nearby callers").hang_up_all();
    Ok(found)
}

/// Reads the offer from a sender that proved itself, and passes it on if it is the first.
fn hand_over(
    mut stream: TcpStream,
    mut session: Session,
    tx: &mpsc::Sender<Incoming>,
    taken: &AtomicBool,
) {
    if taken.load(Ordering::Acquire) {
        return;
    }
    let Ok(offer) = read_message::<Offer>(
        &mut stream,
        &mut session,
        Instant::now() + HANDSHAKE,
        &never,
    ) else {
        return;
    };
    if taken.swap(true, Ordering::AcqRel) {
        return;
    }
    let _ = tx.send(Incoming {
        stream,
        session,
        offer,
    });
}

/// [`find`], with the error a person should see when nobody answered.
pub fn find_or_explain(party: &Party, wait: Duration, cancel: &Cancel) -> Result<Incoming> {
    find(party, wait, cancel)?.ok_or_else(|| hinted(NOT_FOUND, NOT_FOUND_HINT))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;

    struct Bytes(Vec<u8>, &'static str);
    impl Source for Bytes {
        fn offer(&self) -> Offer {
            Offer {
                name: self.1.into(),
                size: self.0.len() as u64,
                archive: false,
                files: 1,
            }
        }
        fn write_to(&self, out: &mut dyn Write) -> Result<()> {
            for chunk in self.0.chunks(100_000) {
                out.write_all(chunk)?;
            }
            Ok(())
        }
    }

    #[derive(Default)]
    struct Count(AtomicU64);
    impl Progress for Count {
        fn set(&self, done: u64) {
            self.0.store(done, Ordering::Relaxed);
        }
    }

    fn sender(byte: u8) -> Party {
        Party::sender(key(byte), None)
    }
    fn receiver(byte: u8) -> Party {
        Party::receiver(key(byte), None)
    }

    fn key(byte: u8) -> NearbyKey {
        // A real code, so the key comes the way the apps make it.
        let words = ["zebra", "zodiac", "zombie", "zipping", "zealot"];
        let last = ["yoyo", "yodel", "yogurt", "yuppie"][byte as usize % 4];
        Code::parse(&format!("{} {last}", words.join(" ")))
            .unwrap()
            .key()
            .unwrap()
    }

    #[test]
    fn packets_round_trip() {
        let tag = [7u8; 16];
        let p = packet(ANSWER, Role::Sender, &tag, 4242);
        assert_eq!(read_packet(&p), Some((ANSWER, Role::Sender, tag, 4242)));
        assert_eq!(read_packet(&p[..10]), None);
    }

    #[test]
    fn too_many_callers_push_out_the_busiest_address_first() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let at = listener.local_addr().unwrap();
        let mut callers = Callers::default();
        let mut ends = Vec::new();
        let mut connect = |callers: &mut Callers| {
            let near = TcpStream::connect(at).unwrap();
            let (far, _) = listener.accept().unwrap();
            let id = callers.accept(&far).unwrap();
            ends.push((near, far));
            id
        };
        // The first caller is from an address of its own; the flood is all from another.
        let honest = connect(&mut callers);
        callers.waiting[0].address = "192.0.2.7".parse().unwrap();
        let flood: Vec<_> = (0..MAX_CALLERS + 5)
            .map(|_| connect(&mut callers))
            .collect();
        assert_eq!(callers.waiting.len(), MAX_CALLERS);
        assert!(callers.take(honest).is_some());
        assert!(callers.take(flood[0]).is_none());
        assert!(callers.take(*flood.last().unwrap()).is_some());
        // Those pushed out are hung up on, so their threads end at once.
        let (near, _) = &mut ends[1];
        near.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        assert_eq!(near.read(&mut [0; 1]).unwrap(), 0);
    }

    #[test]
    fn dials_are_limited_in_all_and_per_address() {
        let mut callers = Callers::default();
        let one: IpAddr = "192.0.2.1".parse().unwrap();
        for _ in 0..MAX_DIALS_PER_ADDRESS {
            assert!(callers.dial(one).is_some());
        }
        assert!(callers.dial(one).is_none());
        for n in MAX_DIALS_PER_ADDRESS..MAX_DIALS {
            assert!(callers.dial(Ipv4Addr::from(n as u32).into()).is_some());
        }
        assert!(callers.dial("192.0.2.2".parse().unwrap()).is_none());
    }

    // One test runs the whole exchange on this computer, so tests never fight over the port.
    #[test]
    fn sends_to_receivers_on_this_computer() {
        let data: Vec<u8> = (0..(5u32 << 20) + 12345)
            .map(|i| (i * 31 % 251) as u8)
            .collect();
        let statuses = Arc::new(Mutex::new(Vec::new()));
        let seen = statuses.clone();
        let sending = receiver(0);
        let mut share = Share::start(
            vec![sender(1), sender(0)],
            Arc::new(Bytes(data.clone(), "film.bin")),
            move |s| seen.lock().unwrap().push(s),
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let cancel = Cancel::new();

        // Nobody shares this one: the search ends empty.
        assert!(
            find(&receiver(2), Duration::from_millis(600), &cancel)
                .unwrap()
                .is_none()
        );

        // Connections that say nothing take no receiver's place. A Windows sender never listens,
        // so nobody can open one to it.
        #[cfg(not(windows))]
        let silent = {
            let asker = Asker::new().unwrap();
            asker.ask(&[receiver(0).tag()], Role::Receiver);
            let deadline = Instant::now() + Duration::from_secs(5);
            let port = loop {
                if let Some((addr, _)) = asker.answers(Role::Receiver).first() {
                    break addr.port();
                }
                assert!(Instant::now() < deadline, "the share did not answer");
                thread::sleep(TICK);
            };
            (0..MAX_CALLERS + 8)
                .map(|_| TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap())
                .collect::<Vec<_>>()
        };

        for round in 0..2 {
            let incoming = find_or_explain(&sending, Duration::from_secs(5), &cancel).unwrap();
            assert_eq!(incoming.offer().size, data.len() as u64);
            assert_eq!(incoming.file_name(), "film.bin");
            let path = dir.path().join(format!("film-{round}.bin"));
            let count = Count::default();
            incoming.save(&path, &count, &cancel).unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), data);
            #[cfg(any(windows, target_os = "macos"))]
            assert!(crate::download_mark::is_set(&path));
            assert_eq!(count.0.load(Ordering::Relaxed), data.len() as u64);
        }
        #[cfg(not(windows))]
        drop(silent);
        // A folder everyone on this computer can change is no place for it.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let shared = tempfile::tempdir_in("/tmp").unwrap();
            let open = std::fs::Permissions::from_mode(0o777);
            std::fs::set_permissions(shared.path(), open).unwrap();
            let path = shared.path().join("film.bin");
            let incoming = find_or_explain(&sending, Duration::from_secs(5), &cancel).unwrap();
            let refused = incoming.save(&path, &Count::default(), &cancel);
            let why = refused.unwrap_err().to_string();
            assert!(why.contains("other local users"), "{why}");
            assert_eq!(std::fs::read_dir(shared.path()).unwrap().count(), 0);
        }
        // A receiver who says no leaves nothing behind.
        find_or_explain(&sending, Duration::from_secs(5), &cancel)
            .unwrap()
            .decline();
        let deadline = Instant::now() + Duration::from_secs(5);
        while share.status().received < 2 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            share.status(),
            Status {
                receiving: 0,
                received: 2
            }
        );
        assert!(statuses.lock().unwrap().iter().any(|s| s.receiving == 1));
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| n.starts_with(".buraq-nearby-"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");

        // A link: only its real sender is taken, even by a receiver who has the same link.
        {
            use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
            use buraq_crypto_core::{MasterKey, new_transfer_id, open_transfer, prepare_upload};
            use buraq_protocol::{Growth, Metadata};
            let secret = Arc::new(SenderSecret::generate(&mut OsRng).unwrap());
            let master = MasterKey::generate(&mut OsRng).unwrap();
            let id = new_transfer_id(&mut OsRng).unwrap();
            let metadata = Metadata {
                schema_version: 1,
                payload_type: PayloadType::SingleFile,
                display_name: "film.bin".into(),
                mime_type: "application/octet-stream".into(),
                total_plaintext_size: data.len() as u64,
                manifest: None,
                nearby_sender: Some(URL_SAFE_NO_PAD.encode(secret.public())),
            };
            let up =
                prepare_upload(&master, id, &metadata, None, 16, Growth::Even, &mut OsRng).unwrap();
            let opened = open_transfer(&master, id, &up.envelope, None).unwrap();
            let expecting = link_receiver(&opened).expect("the sender serves nearby");
            // Someone else with the link, posing as its sender, is not taken.
            let impostor = Share::start(
                vec![Party::sender(opened.nearby_key(), None)],
                Arc::new(Bytes(vec![0; 10], "fake.bin")),
                |_| {},
            )
            .unwrap();
            assert!(
                find(&expecting, Duration::from_millis(900), &cancel)
                    .unwrap()
                    .is_none()
            );
            drop(impostor);
            let real = Share::start(
                vec![
                    LinkSender {
                        key: up.nearby_key(),
                        secret,
                    }
                    .party(),
                ],
                Arc::new(Bytes(data.clone(), "film.bin")),
                |_| {},
            )
            .unwrap();
            let incoming = find_or_explain(&expecting, Duration::from_secs(5), &cancel).unwrap();
            let path = dir.path().join("link.bin");
            incoming.save(&path, &Count::default(), &cancel).unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), data);
            drop(real);
        }

        // A cut-off transfer saves nothing.
        let incoming = find_or_explain(&sending, Duration::from_secs(5), &cancel).unwrap();
        share.stop();
        let path = dir.path().join("cut.bin");
        assert!(incoming.save(&path, &Count::default(), &cancel).is_err());
        assert!(!path.exists());
        assert!(
            find(&sending, Duration::from_millis(500), &cancel)
                .unwrap()
                .is_none()
        );

        // A pending receiver loses its socket at expiry even if the app keeps the share.
        let party = sender(1);
        let waiting = receiver(1);
        let source = Arc::new(Bytes(vec![1; 32], "expires.bin"));
        let expires = crate::state::now() + 8;
        let expiring = Share::start_until(vec![party], source, Some(expires), |_| {}).unwrap();
        let incoming = find_or_explain(&waiting, Duration::from_secs(5), &cancel).unwrap();
        while !expiring.shared.stopped() {
            thread::sleep(TICK);
        }
        let path = dir.path().join("expired.bin");
        assert!(incoming.save(&path, &Count::default(), &cancel).is_err());
        assert!(!path.exists());
    }
}
