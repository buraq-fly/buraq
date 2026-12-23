// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Ayan Liaqat. Licensed under the AGPL, with additional terms in NOTICE.
//! Everything people read in the terminal. Data such as links and paths goes to stdout.
//! Everything else goes to stderr, so pipes stay clean.

use anstream::{eprint, eprintln};
use anstyle::{Ansi256Color, AnsiColor, Style};
use std::{
    env,
    fmt::Display,
    io::{self, IsTerminal, Write},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const AMBER: Style = Style::new()
    .bold()
    .fg_color(Some(anstyle::Color::Ansi256(Ansi256Color(208))));
const GOOD: Style = AnsiColor::Green.on_default().bold();
const WARN: Style = AnsiColor::Yellow.on_default().bold();
const BAD: Style = AnsiColor::Red.on_default().bold();
const STRONG: Style = Style::new().bold();
const DIM: Style = Style::new().dimmed();

pub const HELP: clap::builder::Styles = clap::builder::Styles::styled()
    .header(AMBER)
    .usage(AMBER)
    .literal(STRONG)
    .placeholder(DIM)
    .error(BAD)
    .valid(GOOD)
    .invalid(WARN);

pub fn amber(text: impl Display) -> String {
    format!("{AMBER}{text}{AMBER:#}")
}
pub fn strong(text: impl Display) -> String {
    format!("{STRONG}{text}{STRONG:#}")
}
pub fn dim(text: impl Display) -> String {
    format!("{DIM}{text}{DIM:#}")
}
pub fn good(text: impl Display) -> String {
    format!("{GOOD}{text}{GOOD:#}")
}
pub fn warm(text: impl Display) -> String {
    format!("{WARN}{text}{WARN:#}")
}

/// Whether a person is watching stderr.
pub fn interactive() -> bool {
    io::stderr().is_terminal() && env::var_os("TERM").is_none_or(|term| term != "dumb")
}
/// Whether we can ask a question and read the answer.
pub fn can_ask() -> bool {
    interactive() && io::stdin().is_terminal()
}
pub fn color() -> bool {
    anstream::AutoStream::choice(&io::stderr()) != anstream::ColorChoice::Never
}
pub fn unicode() -> bool {
    if cfg!(windows) {
        return env::var_os("WT_SESSION").is_some() || env::var_os("TERM_PROGRAM").is_some();
    }
    ["LC_ALL", "LC_CTYPE", "LANG"]
        .into_iter()
        .find_map(|name| env::var(name).ok().filter(|value| !value.is_empty()))
        .is_none_or(|value| {
            let value = value.to_ascii_lowercase();
            value.contains("utf-8") || value.contains("utf8")
        })
}
fn symbol(fancy: &'static str, plain: &'static str) -> &'static str {
    if unicode() { fancy } else { plain }
}

pub fn blank() {
    eprintln!();
}
pub fn title(text: impl Display) {
    eprintln!("\n  {} {}", amber(symbol("◆", "*")), strong(text));
}
pub fn line(text: impl Display) {
    eprintln!("  {text}");
}
pub fn done(text: impl Display) {
    eprintln!("  {} {text}", good(symbol("✓", "ok")));
}
pub fn note(text: impl Display) {
    eprintln!("  {} {text}", dim(symbol("·", "-")));
}
pub fn warn(text: impl Display) {
    eprintln!("  {} {text}", warm(symbol("!", "!")));
}
/// A label and a value in two columns.
pub fn row(label: &str, value: impl Display) {
    eprintln!("  {} {value}", dim(format!("{label:<10}")));
}
/// One check in `buraq doctor`.
pub fn check(passed: Option<bool>, label: &str, value: impl Display) {
    let mark = match passed {
        Some(true) => good(symbol("✓", "ok")),
        Some(false) => format!("{BAD}{}{BAD:#}", symbol("✗", "x")),
        None => dim(symbol("·", "-")),
    };
    eprintln!("  {mark} {} {value}", strong(format!("{label:<12}")));
}
/// What went wrong, then what to do about it.
pub fn problem(message: &str, hint: Option<&str>) {
    let mut lines = message.lines();
    eprintln!(
        "\n  {BAD}{}{BAD:#} {}",
        symbol("✗", "x"),
        strong(capitalized(lines.next().unwrap_or("Something went wrong")))
    );
    for rest in lines {
        eprintln!("    {}", dim(rest));
    }
    if let Some(hint) = hint {
        for text in hint.lines() {
            eprintln!("    {text}");
        }
    }
    eprintln!();
}
fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

/// Asks a yes or no question. Anything but yes is no.
pub fn confirm(question: &str) -> io::Result<bool> {
    eprint!("  {} {question} {} ", amber("?"), dim("[y/N]"));
    io::stderr().flush()?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    Ok(matches!(
        answer.trim().to_ascii_lowercase().as_str(),
        "y" | "yes"
    ))
}
/// Asks a yes or no question where Enter means yes. Anything but no is yes.
pub fn confirm_yes(question: &str) -> io::Result<bool> {
    eprint!("  {} {question} {} ", amber("?"), dim("[Y/n]"));
    io::stderr().flush()?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    Ok(!matches!(
        answer.trim().to_ascii_lowercase().as_str(),
        "n" | "no"
    ))
}
pub fn ask(question: &str) -> io::Result<String> {
    eprint!("  {} {question} ", amber("?"));
    io::stderr().flush()?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    Ok(answer.trim().to_owned())
}

pub fn size(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    // From 999.5 on, a whole number would read "1000 KB".
    while value >= 999.5 && unit + 1 < UNITS.len() {
        value /= 1000.0;
        unit += 1;
    }
    if unit == 0 || value >= 99.95 {
        format!("{value:.0} {}", UNITS[unit])
    } else {
        let text = format!("{value:.1}");
        format!(
            "{} {}",
            text.strip_suffix(".0").unwrap_or(&text),
            UNITS[unit]
        )
    }
}
pub fn span(seconds: u64) -> String {
    let (d, h, m) = (seconds / 86_400, seconds / 3_600 % 24, seconds / 60 % 60);
    match (d, h, m, seconds % 60) {
        (0, 0, 0, s) => format!("{s}s"),
        (0, 0, m, 0) => format!("{m}m"),
        (0, 0, m, s) => format!("{m}m {s}s"),
        (0, h, 0, _) => format!("{h}h"),
        (0, h, m, _) => format!("{h}h {m}m"),
        (d, 0, _, _) => format!("{d}d"),
        (d, h, _, _) => format!("{d}d {h}h"),
    }
}
pub fn minutes(minutes: u32) -> String {
    span(u64::from(minutes) * 60)
}

/// Text from another computer, such as a file name, with nothing that can drive the terminal,
/// reorder what is around it, break the line or hide.
pub fn plain(text: &str) -> String {
    text.chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    *c,
                    '\u{061c}'
                        | '\u{200b}'
                        | '\u{200e}'
                        | '\u{200f}'
                        | '\u{2028}'..='\u{202e}'
                        | '\u{2060}'..='\u{206f}'
                        | '\u{feff}'
                )
        })
        .collect()
}
pub fn shorten(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(width.saturating_sub(1)).collect();
    out.push(if unicode() { '…' } else { '~' });
    out
}
pub fn width() -> usize {
    #[cfg(unix)]
    if let Ok(size) = rustix::termios::tcgetwinsize(rustix::stdio::stderr())
        && size.ws_col > 0
    {
        return usize::from(size.ws_col);
    }
    #[cfg(windows)]
    if let Some(columns) = crate::win::width() {
        return columns;
    }
    env::var("COLUMNS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(80)
}

#[derive(Clone)]
pub struct Meter(Arc<Live>);
impl Meter {
    pub fn set(&self, done: u64) {
        self.0.done.store(done, Ordering::Relaxed);
    }
    pub fn set_sender_edge(&self, done: u64) {
        self.0.sender_edge.store(done, Ordering::Relaxed);
    }
}

struct Live {
    done: AtomicU64,
    sender_edge: AtomicU64,
    stop: AtomicBool,
    label: Mutex<String>,
}

/// A spinner, or a progress bar when there is a total. Draws only for a person.
pub struct Progress {
    live: Arc<Live>,
    painter: Option<JoinHandle<()>>,
    started: Instant,
}
impl Progress {
    pub fn spinner(label: impl Into<String>) -> Self {
        Self::start(label.into(), None, interactive())
    }
    pub fn bytes(label: impl Into<String>, total: u64) -> Self {
        Self::start(label.into(), Some(total), interactive())
    }
    pub fn silent() -> Self {
        Self::start(String::new(), None, false)
    }
    fn start(label: String, total: Option<u64>, draw: bool) -> Self {
        let live = Arc::new(Live {
            done: AtomicU64::new(0),
            sender_edge: AtomicU64::new(0),
            stop: AtomicBool::new(false),
            label: Mutex::new(label),
        });
        let painter = draw.then(|| {
            let live = live.clone();
            thread::spawn(move || paint(&live, total))
        });
        Self {
            live,
            painter,
            started: Instant::now(),
        }
    }
    pub fn set(&self, done: u64) {
        self.live.done.store(done, Ordering::Relaxed);
    }
    /// A handle that can move the bar from another thread.
    pub fn meter(&self) -> Meter {
        Meter(self.live.clone())
    }
    pub fn say(&self, label: impl Into<String>) {
        *self.live.label.lock().unwrap() = label.into();
    }
    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }
}
impl Drop for Progress {
    fn drop(&mut self) {
        self.live.stop.store(true, Ordering::Relaxed);
        if let Some(painter) = self.painter.take() {
            let _ = painter.join();
        }
    }
}

fn paint(live: &Live, total: Option<u64>) {
    let frames: &[&str] = if unicode() {
        &["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
    } else {
        &["|", "/", "-", "\\"]
    };
    let mut active = Instant::now();
    let mut rate = 0f64;
    let mut last = (Instant::now(), 0u64);
    let mut err = anstream::stderr();
    let _ = write!(err, "\x1b[?25l");
    for tick in 0usize.. {
        if live.stop.load(Ordering::Relaxed) {
            break;
        }
        let done = live.done.load(Ordering::Relaxed);
        let sender_edge = live.sender_edge.load(Ordering::Relaxed);
        let since = last.0.elapsed().as_secs_f64();
        if since >= 0.5 {
            let now = done.saturating_sub(last.1) as f64 / since;
            if now > 0.0 {
                active = Instant::now();
            }
            rate = if active.elapsed() >= Duration::from_secs(2) {
                0.0
            } else if rate == 0.0 {
                now
            } else {
                rate * 0.7 + now * 0.3
            };
            last = (Instant::now(), done);
        }
        let label = live.label.lock().unwrap().clone();
        let frame = amber(frames[tick % frames.len()]);
        let text = match total {
            None => format!("{frame} {}", shorten(&label, width().saturating_sub(6))),
            Some(total) => format!(
                "{frame} {label} {}",
                meter(done, total, sender_edge, rate, label.chars().count())
            ),
        };
        let _ = write!(err, "\r\x1b[2K  {text}");
        let _ = err.flush();
        thread::sleep(Duration::from_millis(100));
    }
    let _ = write!(err, "\r\x1b[2K\x1b[?25h");
    let _ = err.flush();
}

fn meter(done: u64, total: u64, sender_edge: u64, rate: f64, label: usize) -> String {
    let fraction = if total == 0 {
        1.0
    } else {
        (done as f64 / total as f64).min(1.0)
    };
    let edge_fraction = if total == 0 || sender_edge <= done {
        fraction
    } else {
        (sender_edge as f64 / total as f64).min(1.0)
    };
    let mut facts = format!("{:>3.0}%", (fraction * 100.0).floor());
    let room = width().saturating_sub(label + 12);
    let detail = format!("  {} of {}", size(done.min(total)), size(total));
    let speed = if rate >= 1.0 {
        let left = total.saturating_sub(done) as f64 / rate;
        let eta = if left < 360_000.0 {
            format!("  {} left", span(left.ceil() as u64))
        } else {
            String::new()
        };
        format!("  {}/s{eta}", size(rate as u64))
    } else {
        String::new()
    };
    let sender = if total > 0 && sender_edge > 0 && sender_edge < total {
        format!(
            "  sender {:.0}%",
            ((sender_edge as f64 / total as f64) * 100.0)
                .floor()
                .min(99.0)
        )
    } else {
        String::new()
    };
    for extra in [detail, speed, sender] {
        if !extra.is_empty() && facts.len() + extra.len() + 12 <= room {
            facts.push_str(&extra);
        }
    }
    let cells = room.saturating_sub(facts.len() + 2).clamp(8, 28);
    let full = (fraction * cells as f64).round() as usize;
    let edge = ((edge_fraction * cells as f64).round() as usize)
        .max(full)
        .min(cells);
    let (on, ahead, off) = (symbol("━", "#"), symbol("╌", "="), symbol("─", "."));
    format!(
        "{}{}{} {facts}",
        amber(on.repeat(full)),
        warm(ahead.repeat(edge - full)),
        dim(off.repeat(cells - edge))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_and_spans_read_naturally() {
        assert_eq!(size(0), "0 B");
        assert_eq!(size(999), "999 B");
        assert_eq!(size(1_000), "1 KB");
        assert_eq!(size(1_550_000), "1.6 MB");
        assert_eq!(size(999_499), "999 KB");
        assert_eq!(size(999_600), "1 MB");
        assert_eq!(size(999_999), "1 MB");
        assert_eq!(size(250_000_000_000), "250 GB");
        assert_eq!(span(42), "42s");
        assert_eq!(span(150), "2m 30s");
        assert_eq!(span(5_400), "1h 30m");
        assert_eq!(minutes(2_880), "2d");
        assert_eq!(minutes(1_500), "1d 1h");
    }

    #[test]
    fn names_from_other_people_cannot_drive_the_terminal() {
        assert_eq!(plain("a\x1b[31mb\u{202e}c\n"), "a[31mbc");
        assert_eq!(
            plain("in\u{200b}voice\u{2028}\u{2060}\u{061c}\u{feff}.pdf"),
            "invoice.pdf"
        );
        assert_eq!(shorten("abcdef", 4).chars().count(), 4);
    }

    #[test]
    fn meter_handles_empty_overfull_and_sender_edge() {
        assert!(meter(0, 0, 0, 0.0, 4).contains("100%"));
        assert!(meter(20, 10, 10, 5.0, 4).contains("100%"));
        assert!(meter(25, 100, 60, 0.0, 4).contains("25%"));
    }
}
