//! A terminal's screen, kept by githostd so that a window opened later sees what the ones before it
//! saw (terminals.rs). It's a terminal emulator with no window: a program's output goes in, and out
//! come the bytes to show, the answers to what the program asked, and, whenever someone joins, the
//! whole screen drawn again.
//!
//! **Why an emulator, and not the last bytes printed:** those start partway through a sequence, are
//! drawn for a size the window may not have, and ask the terminal questions again, whose answers
//! would then be typed into the program.
//!
//! **githostd is the terminal, and windows only draw.** A program's questions (where's the cursor,
//! what are the colors) are answered here once and never shown to a window, so two windows don't type
//! two answers and a program isn't left waiting when there are none. Only whole sequences are passed
//! on, so a screen drawn between two reads is never followed by the second half of one.
//!
//! **What's on a screen can be a secret** (a sign-in link, a code pasted back). It's held in memory
//! only, for as long as the terminal lives, and nothing here prints or records any of it, a panic's
//! message included (`quietly`).

use std::sync::{Arc, Mutex};

use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Cursor, Dimensions, Grid};
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::{Cell, Flags, Hyperlink};
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{
    CharsetIndex, Color, CursorShape, NamedColor, Processor, Rgb, StandardCharset,
};

/// Lines kept above the screen. A cell is 24 bytes, so a full history 200 columns wide is 24 MB.
const HISTORY: usize = 5_000;
/// The longest sequence kept whole: a copy to the clipboard (OSC 52) can be long. A longer one is dropped.
const MAX_SEQUENCE: usize = 1 << 20;
/// A title, at most.
const MAX_TITLE: usize = 200;

/// What the emulator says as it reads: answers for the program, and its title.
#[derive(Default)]
struct Said {
    answers: Vec<u8>,
    title: String,
    /// The window's own foreground and background, for a program that asks whether it's light or dark.
    foreground: Option<Rgb>,
    background: Option<Rgb>,
}

#[derive(Clone, Default)]
struct Listener(Arc<Mutex<Said>>);

impl Listener {
    fn with<T>(&self, f: impl FnOnce(&mut Said) -> T) -> T {
        f(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }
}

impl EventListener for Listener {
    fn send_event(&self, event: Event) {
        self.with(|said| match event {
            Event::PtyWrite(text) => said.answers.extend_from_slice(text.as_bytes()),
            Event::Title(title) => said.title = title.chars().take(MAX_TITLE).collect(),
            Event::ResetTitle => said.title.clear(),
            Event::ColorRequest(index, format) => {
                let color = match index {
                    i if i == NamedColor::Background as usize => said.background,
                    i if i == NamedColor::Foreground as usize
                        || i == NamedColor::Cursor as usize =>
                    {
                        said.foreground
                    }
                    _ => None,
                };
                if let Some(color) = color {
                    said.answers.extend_from_slice(format(color).as_bytes());
                }
            }
            // A program's copy goes to the windows as it came; reading a clipboard is never answered.
            _ => {}
        });
    }
}

struct Size {
    cols: usize,
    rows: usize,
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

/// Where the reader is in a program's output.
#[derive(Clone, Copy, PartialEq)]
enum At {
    Text,
    /// In a character of this many more bytes.
    Char(u8),
    Escape,
    /// `ESC` and an intermediate, such as `ESC (`: its next byte ends it, a `[` included.
    EscapeMore,
    Csi,
    /// A string (OSC, DCS, APC, PM, SOS), and whether a BEL ends it.
    Str {
        bell_ends: bool,
    },
    /// An `ESC` inside a string, which ends it.
    StrEscape {
        bell_ends: bool,
    },
}

/// Who a whole sequence is for.
#[derive(Debug, PartialEq)]
enum For {
    Both,
    /// A question: the emulator answers it, and no window sees it.
    Emulator,
    Windows,
    Nobody,
}

pub struct Screen {
    term: Term<Listener>,
    parser: Processor,
    said: Listener,
    at: At,
    /// The sequence or character being read, kept until it's whole.
    part: Vec<u8>,
    dropping: bool,
    /// The rows a program scrolls within (DECSTBM), from 1: the emulator keeps it to itself.
    region: Option<(usize, usize)>,
}

/// What a read of a program's output came to.
#[derive(Default)]
pub struct Fed {
    /// For the windows.
    pub show: Vec<u8>,
    /// For the program, as if typed.
    pub answers: Vec<u8>,
    pub titled: bool,
}

impl Screen {
    pub fn new(cols: u16, rows: u16) -> Screen {
        let said = Listener::default();
        let config = Config {
            scrolling_history: HISTORY,
            ..Config::default()
        };
        Screen {
            term: Term::new(config, &size(cols, rows), said.clone()),
            parser: Processor::new(),
            said,
            at: At::Text,
            part: Vec::new(),
            dropping: false,
            region: None,
        }
    }

    pub fn size(&self) -> (u16, u16) {
        (self.term.columns() as u16, self.term.screen_lines() as u16)
    }

    pub fn title(&self) -> String {
        self.said.with(|s| s.title.clone())
    }

    /// The window's own colors, told by the page.
    pub fn colors(&mut self, foreground: Option<Rgb>, background: Option<Rgb>) {
        self.said.with(|s| {
            s.foreground = foreground;
            s.background = background;
        });
    }

    pub fn resize(&mut self, cols: u16, rows: u16) {
        self.term.resize(size(cols, rows));
        self.region = None;
    }

    /// Read a program's output.
    pub fn feed(&mut self, bytes: &[u8]) -> Fed {
        let before = self.title();
        let (mut show, mut emulate) = (Vec::with_capacity(bytes.len()), Vec::new());
        for &b in bytes {
            self.byte(b, &mut show, &mut emulate);
        }
        self.parser.advance(&mut self.term, &emulate);
        let answers = self.said.with(|s| std::mem::take(&mut s.answers));
        Fed {
            show,
            answers,
            titled: self.title() != before,
        }
    }

    fn byte(&mut self, b: u8, show: &mut Vec<u8>, emulate: &mut Vec<u8>) {
        const CANCEL: [u8; 2] = [0x18, 0x1a];
        if self.at == At::Text {
            let more = match b {
                0x1b => {
                    self.begin(At::Escape, b);
                    return;
                }
                0xc2..=0xdf => 1,
                0xe0..=0xef => 2,
                0xf0..=0xf4 => 3,
                _ => {
                    show.push(b);
                    emulate.push(b);
                    return;
                }
            };
            self.begin(At::Char(more), b);
            return;
        }
        // What ends early (a broken character, a sequence cut by another) goes on as it is, and the
        // byte that cut it is read afresh.
        let cut = match self.at {
            At::Char(_) => b & 0xc0 != 0x80,
            At::Escape | At::EscapeMore | At::Csi => b == 0x1b,
            _ => false,
        };
        if cut {
            self.whole(show, emulate);
            self.byte(b, show, emulate);
            return;
        }
        if let At::StrEscape { .. } = self.at
            && b != b'\\'
        {
            // The string ended at its ESC, which begins what comes now.
            self.part.pop();
            self.whole(show, emulate);
            self.begin(At::Escape, 0x1b);
            self.byte(b, show, emulate);
            return;
        }
        if self.part.len() >= MAX_SEQUENCE {
            self.part.clear();
            self.dropping = true;
        }
        self.part.push(b);
        let next = match self.at {
            At::Text => None,
            At::Char(1) => None,
            At::Char(n) => Some(At::Char(n - 1)),
            _ if CANCEL.contains(&b) => None,
            At::Escape => match b {
                b'[' => Some(At::Csi),
                b']' => Some(At::Str { bell_ends: true }),
                b'P' | b'X' | b'^' | b'_' => Some(At::Str { bell_ends: false }),
                0x20..=0x2f => Some(At::EscapeMore),
                0x30..=0x7e => None,
                _ => Some(At::Escape),
            },
            At::EscapeMore => (!(0x30..=0x7e).contains(&b)).then_some(At::EscapeMore),
            At::Csi => (!(0x40..=0x7e).contains(&b)).then_some(At::Csi),
            At::Str { bell_ends: true } if b == 0x07 => None,
            At::Str { bell_ends } if b == 0x1b => Some(At::StrEscape { bell_ends }),
            At::Str { .. } => Some(self.at),
            At::StrEscape { .. } => None,
        };
        match next {
            Some(at) => self.at = at,
            None => self.whole(show, emulate),
        }
    }

    fn begin(&mut self, at: At, b: u8) {
        self.at = at;
        self.part.push(b);
    }

    /// The part being read is whole: on to whom it's for.
    fn whole(&mut self, show: &mut Vec<u8>, emulate: &mut Vec<u8>) {
        self.at = At::Text;
        let part = std::mem::take(&mut self.part);
        if std::mem::take(&mut self.dropping) {
            return;
        }
        if let Some(region) = region_of(&part) {
            self.region = region;
        }
        let whom = whom(&part);
        if matches!(whom, For::Both | For::Windows) {
            show.extend_from_slice(&part);
        }
        if matches!(whom, For::Both | For::Emulator) {
            emulate.extend_from_slice(&part);
        }
    }

    /// `redraw`, for a person's own terminal over ssh. Nothing of theirs is reset, and since everything printed
    /// from now on goes to it as it is, a sequence only half read is begun.
    pub fn redraw_over_ssh(&mut self) -> Vec<u8> {
        let mut out = b"\x1b[0m\x1b[H\x1b[2J".to_vec();
        let drawn = self.redraw();
        out.extend_from_slice(drawn.strip_prefix(b"\x1bc").unwrap_or(&drawn));
        out.extend_from_slice(&self.part);
        out
    }

    /// What puts a person's own terminal back as a program here found it, for one that stops showing this screen
    /// while the program goes on.
    pub fn let_go(&self) -> Vec<u8> {
        let mode = self.term.mode();
        let mut out = b"\x1b[0m".to_vec();
        if self.region.is_some() {
            out.extend_from_slice(b"\x1b7\x1b[r\x1b8");
        }
        for (on, unset) in [
            (TermMode::ORIGIN, "\x1b[?6l"),
            (TermMode::APP_CURSOR, "\x1b[?1l"),
            (TermMode::APP_KEYPAD, "\x1b>"),
            (TermMode::MOUSE_REPORT_CLICK, "\x1b[?1000l"),
            (TermMode::MOUSE_DRAG, "\x1b[?1002l"),
            (TermMode::MOUSE_MOTION, "\x1b[?1003l"),
            (TermMode::UTF8_MOUSE, "\x1b[?1005l"),
            (TermMode::SGR_MOUSE, "\x1b[?1006l"),
            (TermMode::FOCUS_IN_OUT, "\x1b[?1004l"),
            (TermMode::BRACKETED_PASTE, "\x1b[?2004l"),
            (TermMode::LINE_FEED_NEW_LINE, "\x1b[20l"),
            // Last, as it goes back to the main screen.
            (TermMode::ALT_SCREEN, "\x1b[?1049l"),
        ] {
            if mode.contains(on) {
                out.extend_from_slice(unset.as_bytes());
            }
        }
        out.extend_from_slice(b"\x1b[?25h\x1b[0 q");
        out
    }

    /// The bytes that draw this screen, its scrollback and its modes in a window of its size,
    /// whatever that window showed before.
    pub fn redraw(&mut self) -> Vec<u8> {
        let mut out = b"\x1bc".to_vec();
        let title = self.title();
        if !title.is_empty() {
            // A title comes from the program: only what can't end the sequence early.
            let title: String = title.chars().filter(|c| !c.is_control()).collect();
            out.extend_from_slice(format!("\x1b]2;{title}\x07").as_bytes());
        }
        for i in 0..=NamedColor::Cursor as usize {
            if let Some(Rgb { r, g, b }) = self.term.colors()[i] {
                let what = match i {
                    i if i == NamedColor::Foreground as usize => "10".to_string(),
                    i if i == NamedColor::Background as usize => "11".to_string(),
                    i if i == NamedColor::Cursor as usize => "12".to_string(),
                    i => format!("4;{i}"),
                };
                out.extend_from_slice(
                    format!("\x1b]{what};rgb:{r:02x}/{g:02x}/{b:02x}\x07").as_bytes(),
                );
            }
        }
        let mode = *self.term.mode();
        if mode.contains(TermMode::ALT_SCREEN) {
            // The emulator shows only the grid in use, and clears the other one as it swaps to it:
            // look at the main one, then put this one back as it was.
            let full = self.term.grid().clone();
            self.term.swap_alt();
            draw(&mut out, self.term.grid());
            place(&mut out, self.term.grid(), &self.term.grid().cursor, 0);
            self.term.swap_alt();
            *self.term.grid_mut() = full;
            // Saves the main screen's cursor, for when the program leaves.
            out.extend_from_slice(b"\x1b[0m\x1b[?1049h\x1b[H");
        }
        let grid = self.term.grid();
        draw(&mut out, grid);
        place(&mut out, grid, &grid.saved_cursor, 0);
        out.extend_from_slice(b"\x1b7\x1b[0m");
        let mut top = 0;
        if let Some((from, to)) = self.region {
            out.extend_from_slice(format!("\x1b[{from};{to}r").as_bytes());
            if mode.contains(TermMode::ORIGIN) {
                top = from - 1;
            }
        }
        for (on, set) in [
            (TermMode::ORIGIN, "\x1b[?6h"),
            (TermMode::APP_CURSOR, "\x1b[?1h"),
            (TermMode::APP_KEYPAD, "\x1b="),
            (TermMode::MOUSE_REPORT_CLICK, "\x1b[?1000h"),
            (TermMode::MOUSE_DRAG, "\x1b[?1002h"),
            (TermMode::MOUSE_MOTION, "\x1b[?1003h"),
            (TermMode::UTF8_MOUSE, "\x1b[?1005h"),
            (TermMode::SGR_MOUSE, "\x1b[?1006h"),
            (TermMode::FOCUS_IN_OUT, "\x1b[?1004h"),
            (TermMode::BRACKETED_PASTE, "\x1b[?2004h"),
            (TermMode::LINE_FEED_NEW_LINE, "\x1b[20h"),
        ] {
            if mode.contains(on) {
                out.extend_from_slice(set.as_bytes());
            }
        }
        let style = self.term.cursor_style();
        let shape = match style.shape {
            CursorShape::Underline => 4,
            CursorShape::Beam => 6,
            _ => 2,
        };
        if shape != 2 || style.blinking {
            let n = shape - u8::from(style.blinking);
            out.extend_from_slice(format!("\x1b[{n} q").as_bytes());
        }
        place(&mut out, grid, &grid.cursor, top);
        if let Some(link) = grid.cursor.template.hyperlink() {
            // Joined partway through printing a link: what comes next is still in it.
            open_link(&mut out, Some(&link));
        }
        // After the last character is drawn: these change how the next ones are.
        for (index, designate) in [(CharsetIndex::G0, '('), (CharsetIndex::G1, ')')] {
            if grid.cursor.charsets[index] == StandardCharset::SpecialCharacterAndLineDrawing {
                out.extend_from_slice(format!("\x1b{designate}0").as_bytes());
            }
        }
        for (on, set) in [
            (mode.contains(TermMode::INSERT), "\x1b[4h"),
            (!mode.contains(TermMode::LINE_WRAP), "\x1b[?7l"),
            (!mode.contains(TermMode::SHOW_CURSOR), "\x1b[?25l"),
        ] {
            if on {
                out.extend_from_slice(set.as_bytes());
            }
        }
        out
    }
}

fn size(cols: u16, rows: u16) -> Size {
    Size {
        // The emulator needs two columns, for a wide character.
        cols: usize::from(cols.max(2)),
        rows: usize::from(rows.max(1)),
    }
}

/// A control sequence's parameters and its last byte: `ESC [ <body> <last>`.
fn csi(part: &[u8]) -> Option<(&[u8], u8)> {
    let (last, rest) = part.strip_prefix(b"\x1b[")?.split_last()?;
    Some((rest, *last))
}

/// Who a whole sequence is for.
fn whom(part: &[u8]) -> For {
    if let Some((body, last)) = csi(part) {
        let question = match last {
            // What kind of terminal is this; where's the cursor (`CSI > n` sets a key mode instead).
            b'c' | b'x' => true,
            b'n' => !body.starts_with(b">"),
            // Is this mode on; which version; which keys.
            b'p' => body.ends_with(b"$"),
            b'q' => body.starts_with(b">"),
            b'u' => body.starts_with(b"?"),
            // How large is the window: 11 to 21. The others move it or keep its title.
            b't' => {
                let n = body.split(|b| *b == b';').next().unwrap_or(b"");
                matches!(
                    std::str::from_utf8(n).map(str::parse::<u32>),
                    Ok(Ok(11..=21))
                )
            }
            // "Draw what follows at once": the emulator would hold it back, and a screen drawn then
            // would miss it.
            b'h' if body == b"?2026" => return For::Windows,
            _ => false,
        };
        return if question { For::Emulator } else { For::Both };
    }
    if let Some(osc) = part.strip_prefix(b"\x1b]") {
        let osc = osc
            .strip_suffix(b"\x07")
            .or_else(|| osc.strip_suffix(b"\x1b\\"))
            .unwrap_or(osc);
        let mut fields = osc.split(|b| *b == b';');
        let n = fields.next().unwrap_or(b"");
        let asks = fields.any(|f| f == b"?");
        return match n {
            // A program may copy to the clipboard, never read it.
            b"52" => {
                if asks {
                    For::Nobody
                } else {
                    For::Windows
                }
            }
            b"4" | b"5" | b"10" | b"11" | b"12" | b"13" | b"14" | b"15" | b"16" | b"17" | b"18"
            | b"19"
                if asks =>
            {
                For::Emulator
            }
            _ => For::Both,
        };
    }
    if part.starts_with(b"\x1bP$q") || part.starts_with(b"\x1bP+q") {
        return For::Nobody;
    }
    For::Both
}

/// The scrolling region a sequence sets, if it sets one: None within for the whole screen.
fn region_of(part: &[u8]) -> Option<Option<(usize, usize)>> {
    if part == b"\x1bc" {
        return Some(None);
    }
    let (body, last) = csi(part)?;
    if last != b'r' || !body.iter().all(|b| b.is_ascii_digit() || *b == b';') {
        return None;
    }
    let text = std::str::from_utf8(body).ok()?;
    let (from, to) = text.split_once(';').unwrap_or((text, ""));
    let from = from.parse().unwrap_or(1).max(1);
    Some(match to.parse::<usize>() {
        Ok(to) if to > from => Some((from, to)),
        _ if from > 1 => Some((from, 9999)),
        _ => None,
    })
}

/// How a cell looks.
#[derive(Clone, PartialEq)]
struct Look {
    fg: Color,
    bg: Color,
    flags: Flags,
    underline: Option<Color>,
}

impl Look {
    fn of(cell: &Cell) -> Look {
        Look {
            fg: cell.fg,
            bg: cell.bg,
            flags: cell.flags
                & (Flags::INVERSE
                    | Flags::BOLD
                    | Flags::ITALIC
                    | Flags::DIM
                    | Flags::HIDDEN
                    | Flags::STRIKEOUT
                    | Flags::ALL_UNDERLINES),
            underline: cell.underline_color(),
        }
    }

    fn write(&self, out: &mut Vec<u8>) {
        let mut sgr = "0".to_string();
        for (flag, code) in [
            (Flags::BOLD, ";1"),
            (Flags::DIM, ";2"),
            (Flags::ITALIC, ";3"),
            (Flags::UNDERLINE, ";4"),
            (Flags::DOUBLE_UNDERLINE, ";4:2"),
            (Flags::UNDERCURL, ";4:3"),
            (Flags::DOTTED_UNDERLINE, ";4:4"),
            (Flags::DASHED_UNDERLINE, ";4:5"),
            (Flags::INVERSE, ";7"),
            (Flags::HIDDEN, ";8"),
            (Flags::STRIKEOUT, ";9"),
        ] {
            if self.flags.contains(flag) {
                sgr.push_str(code);
            }
        }
        sgr.push_str(&color(self.fg, 30));
        sgr.push_str(&color(self.bg, 40));
        if let Some(c) = self.underline {
            sgr.push_str(&color(c, 50));
        }
        out.extend_from_slice(format!("\x1b[{sgr}m").as_bytes());
    }
}

/// A color as SGR parameters, from `base` (30 for text, 40 behind it, 50 for an underline).
fn color(c: Color, base: u8) -> String {
    match c {
        Color::Named(n) => match n as usize {
            n @ 0..=7 if base < 50 => format!(";{}", base as usize + n),
            n @ 8..=15 if base < 50 => format!(";{}", base as usize + 60 + n - 8),
            n @ 0..=15 => format!(";58;5;{n}"),
            // The default, which the leading 0 set.
            _ => String::new(),
        },
        Color::Indexed(n) => format!(";{};5;{n}", base + 8),
        Color::Spec(Rgb { r, g, b }) => format!(";{};2;{r};{g};{b}", base + 8),
    }
}

/// Draw every line of `grid`, its history first, from the top left of a clear screen.
fn draw(out: &mut Vec<u8>, grid: &Grid<Cell>) {
    let blank = Cell::default();
    let mut look = Look::of(&blank);
    let mut link: Option<Hyperlink> = None;
    let last_col = grid.columns() - 1;
    let (mut wrapped, mut line) = (false, grid.topmost_line());
    while line <= grid.bottommost_line() {
        let row = &grid[line];
        // A line that wraps is drawn whole with nothing after it, so the window wraps it too and
        // knows the next one as its rest: a long link stays one link.
        let wraps =
            row[Column(last_col)].flags.contains(Flags::WRAPLINE) && line < grid.bottommost_line();
        let shown = if wraps {
            grid.columns()
        } else {
            let used = (0..grid.columns())
                .rev()
                .find(|c| {
                    let cell = &row[Column(*c)];
                    cell.c != ' ' && cell.c != '\t'
                        || Look::of(cell) != Look::of(&blank)
                        || cell.hyperlink().is_some()
                })
                .map_or(0, |c| c + 1);
            // The rest of a wrapped line needs a character to wrap with.
            used.max(usize::from(wrapped))
        };
        for c in 0..shown {
            let cell = &row[Column(c)];
            // The second half of a wide character, and the gap one leaves when it won't fit.
            if cell
                .flags
                .intersects(Flags::WIDE_CHAR_SPACER | Flags::LEADING_WIDE_CHAR_SPACER)
            {
                continue;
            }
            put(out, cell, &mut look, &mut link);
        }
        if look != Look::of(&blank) {
            look = Look::of(&blank);
            // Before the line ends, or the window would fill a new line with this background.
            out.extend_from_slice(b"\x1b[0m");
        }
        if !wraps && line < grid.bottommost_line() {
            out.extend_from_slice(b"\r\n");
        }
        wrapped = wraps;
        line += 1;
    }
    if link.is_some() {
        open_link(out, None);
    }
}

/// What's drawn next is in this link, or in none.
fn open_link(out: &mut Vec<u8>, link: Option<&Hyperlink>) {
    let to = link.map_or(";".to_string(), |l| format!("id={};{}", l.id(), l.uri()));
    out.extend_from_slice(format!("\x1b]8;{to}\x1b\\").as_bytes());
}

/// Draw one cell, changing how things look first where it differs from `look` and `link`.
fn put(out: &mut Vec<u8>, cell: &Cell, look: &mut Look, link: &mut Option<Hyperlink>) {
    let its = Look::of(cell);
    if its != *look {
        its.write(out);
        *look = its;
    }
    let to = cell.hyperlink();
    if to != *link {
        open_link(out, to.as_ref());
        *link = to;
    }
    let mut buf = [0; 4];
    let c = if cell.c == '\t' { ' ' } else { cell.c };
    out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
    for c in cell.zerowidth().unwrap_or(&[]) {
        out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
    }
}

/// Put the window's cursor where `cursor` is, with how it draws. `top`: the row it counts from.
fn place(out: &mut Vec<u8>, grid: &Grid<Cell>, cursor: &Cursor<Cell>, top: usize) {
    let bottom = grid.screen_lines() as i32 - 1;
    let line = cursor.point.line.0.clamp(0, bottom);
    let row = &grid[Line(line)];
    let mut col = cursor.point.column.0.min(grid.columns() - 1);
    // A line filled to its end waits for the next character to wrap: only drawing its last one again
    // leaves a window waiting the same way.
    let waits = cursor.input_needs_wrap && cursor.point.line.0 == line;
    if waits && col > 0 && row[Column(col)].flags.contains(Flags::WIDE_CHAR_SPACER) {
        col -= 1;
    }
    let at = format!(
        "\x1b[{};{}H",
        (line as usize).saturating_sub(top) + 1,
        col + 1
    );
    out.extend_from_slice(at.as_bytes());
    if waits {
        let (mut look, mut link) = (Look::of(&Cell::default()), None);
        put(out, &row[Column(col)], &mut look, &mut link);
        if link.is_some() {
            open_link(out, None);
        }
    }
    Look::of(&cursor.template).write(out);
}

thread_local! {
    static QUIET: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Run `f`, which reads what's on a screen: None if it panicked, and nothing of the panic printed but
/// that it happened. Rust quotes the text it failed on, and this text may be someone's sign-in.
pub fn quietly<T>(f: impl FnOnce() -> T) -> Option<T> {
    static HOOK: std::sync::Once = std::sync::Once::new();
    HOOK.call_once(|| {
        let before = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if QUIET.get() {
                let at = info
                    .location()
                    .map_or(String::new(), |l| format!(" at {}:{}", l.file(), l.line()));
                eprintln!("a terminal's screen couldn't be read{at}");
            } else {
                before(info);
            }
        }));
    });
    let was = QUIET.replace(true);
    let got = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).ok();
    QUIET.set(was);
    got
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Everything a person sees of a screen: each line's text, whether it wraps, how it looks, its links.
    fn seen(s: &Screen) -> Vec<String> {
        let g = s.term.grid();
        let mut out = Vec::new();
        let mut line = g.topmost_line();
        while line <= g.bottommost_line() {
            let row = &g[line];
            let mut text = String::new();
            let mut was = String::new();
            for c in 0..g.columns() {
                let cell = &row[Column(c)];
                let look = Look::of(cell);
                let is = format!(
                    "{:?}{:?}{:?}{:?}{:?}",
                    look.fg,
                    look.bg,
                    look.flags,
                    look.underline,
                    cell.hyperlink().map(|l| l.uri().to_string())
                );
                if is != was {
                    text.push_str(&format!("<{is}>"));
                    was = is;
                }
                if cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
                    continue;
                }
                text.push(cell.c);
                text.extend(cell.zerowidth().unwrap_or(&[]));
            }
            if row[Column(g.columns() - 1)].flags.contains(Flags::WRAPLINE) {
                text.push('↩');
            }
            out.push(text);
            line += 1;
        }
        out
    }

    /// A window that joins `s` now shows what it shows, and goes on the same after `then`.
    fn same_after_join(s: &mut Screen, then: &[u8]) {
        let (cols, rows) = s.size();
        let mut joined = Screen::new(cols, rows);
        joined.feed(b"what the window showed before\r\n\x1b[31m\x1b[?1049h");
        joined.feed(&s.redraw());
        for step in [&b""[..], then] {
            let show = s.feed(step).show;
            joined.feed(&show);
            assert_eq!(seen(s), seen(&joined));
            assert_eq!(s.term.mode(), joined.term.mode());
            assert_eq!(s.term.grid().cursor.point, joined.term.grid().cursor.point);
            assert_eq!(
                s.term.grid().cursor.input_needs_wrap,
                joined.term.grid().cursor.input_needs_wrap
            );
            assert_eq!(s.title(), joined.title());
        }
    }

    const LINK: &str = "https://claude.example/oauth/authorize?code=true&client_id=made-up-for-a-test&response_type=code&redirect_uri=https%3A%2F%2Fexample.com%2Fcallback&scope=user%3Ainference&code_challenge=abcdefghijklmnopqrstuvwxyz0123456789&state=zyxwvutsrqponmlkjihgfedcba";

    #[test]
    fn a_long_link_comes_back_as_one_line() {
        let mut s = Screen::new(40, 10);
        s.feed(format!("Open this:\r\n\r\n{LINK}\r\n\r\nPaste the code > ").as_bytes());
        same_after_join(&mut s, b"abc");
        // As a window has it: rows joined where they wrap.
        let mut joined = Screen::new(40, 10);
        joined.feed(&s.redraw());
        let g = joined.term.grid();
        let mut text = String::new();
        let mut line = g.topmost_line();
        while line <= g.bottommost_line() {
            let row = &g[line];
            text.extend((0..40).map(|c| row[Column(c)].c));
            if !row[Column(39)].flags.contains(Flags::WRAPLINE) {
                text.push('\n');
            }
            line += 1;
        }
        assert!(text.contains(LINK), "{text}");
    }

    #[test]
    fn looks_links_and_wide_characters_come_back() {
        let mut s = Screen::new(20, 6);
        s.feed("\x1b[1;38;2;1;2;3;48;5;200mbold\x1b[0m \x1b[4:3;58;5;9mwavy\x1b[0m\x1b[44m   \x1b[0m\r\n".as_bytes());
        s.feed(
            "\x1b]8;;https://a.example/x\x1b\\a link that is longer than a line\x1b]8;;\x1b\\\r\n"
                .as_bytes(),
        );
        s.feed("日本語日本語日本語日本語 e\u{301} 👍\r\n\x1b[7;91m".as_bytes());
        same_after_join(&mut s, "red 日\r\n".as_bytes());
    }

    #[test]
    fn a_line_filled_to_its_end_still_waits_to_wrap() {
        let mut s = Screen::new(10, 4);
        s.feed(b"\x1b[32m0123456789");
        same_after_join(&mut s, b"next");
        let mut s = Screen::new(10, 4);
        s.feed("01234567日".as_bytes());
        same_after_join(&mut s, b"next");
    }

    #[test]
    fn history_comes_back_and_ends_at_its_limit() {
        let mut s = Screen::new(30, 5);
        for i in 0..HISTORY + 100 {
            s.feed(format!("line {i}\r\n").as_bytes());
        }
        same_after_join(&mut s, b"more\r\nand more\r\n");
        assert_eq!(s.term.grid().history_size(), HISTORY);
    }

    #[test]
    fn a_full_screen_program_comes_back_with_what_was_under_it() {
        let mut s = Screen::new(30, 8);
        s.feed(b"$ vim notes\r\n\x1b[?1049h\x1b[2J\x1b[2;7r\x1b[?1h\x1b=\x1b[?25l\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[2;1Hone\r\ntwo\x1b7\x1b[8;1Hstatus\x1b[7;1H");
        // Scrolls within its region, puts the cursor back, then leaves.
        same_after_join(&mut s, b"\nmore\n\x1b8!");
        same_after_join(&mut s, b"\x1b[r\x1b[?1049l\x1b[?25h$ ");
    }

    #[test]
    fn origin_insert_no_wrap_and_line_drawing_come_back() {
        let mut s = Screen::new(12, 6);
        s.feed(b"abcdef\x1b[2;5r\x1b[?6h\x1b[2;3H\x1b[4h\x1b[?7l\x1b(0");
        same_after_join(&mut s, b"qqq\x1b(B\x1b[1;1Htop0123456789xyz");
    }

    #[test]
    fn questions_are_answered_once_and_never_shown() {
        let mut s = Screen::new(80, 24);
        s.colors(
            None,
            Some(Rgb {
                r: 255,
                g: 255,
                b: 255,
            }),
        );
        let f = s.feed(b"a\x1b[c\x1b[6n\x1b[?2026$p\x1b[>0q\x1b[?u\x1b[18t\x1b]11;?\x07\x1b]52;c;?\x07\x1bP+q544e\x1b\\b");
        assert_eq!(f.show, b"ab");
        let answers = String::from_utf8(f.answers).unwrap();
        assert!(answers.starts_with("\x1b[?6c\x1b[1;2R"), "{answers:?}");
        assert!(
            answers.contains("\x1b]11;rgb:ffff/ffff/ffff"),
            "{answers:?}"
        );
        assert!(!answers.contains("]52"), "{answers:?}");
        // Drawing the screen asks nothing.
        let mut joined = Screen::new(80, 24);
        assert!(joined.feed(&s.redraw()).answers.is_empty());
    }

    #[test]
    fn a_copy_reaches_the_windows_whole() {
        let mut s = Screen::new(80, 24);
        let copy = b"\x1b]52;c;aGk=\x07";
        assert!(s.feed(&copy[..5]).show.is_empty());
        assert_eq!(s.feed(&copy[5..]).show, copy);
        // One too long to keep is dropped, and what follows it isn't.
        let mut long = b"\x1b]52;c;".to_vec();
        long.resize(MAX_SEQUENCE * 2, b'A');
        long.extend_from_slice(b"\x07after");
        assert_eq!(s.feed(&long).show, b"after");
    }

    #[test]
    fn a_read_that_ends_anywhere_shows_the_same() {
        let all = "é\x1b[31mred\x1b[0m\x1b]0;a title\x1b\\日\x1b(B\x1b[?2026hx\x1b[?2026l\x1b]8;;https://a.example\x07l\x1b]8;;\x07\x1b[1\x1b[32mcut\x18".as_bytes();
        let mut whole = Screen::new(20, 4);
        let shown = whole.feed(all).show;
        for at in 0..all.len() {
            let mut s = Screen::new(20, 4);
            let first = s.feed(&all[..at]).show;
            // Someone joins between the two reads, and gets the rest.
            let mut joined = Screen::new(20, 4);
            joined.feed(&s.redraw());
            let rest = s.feed(&all[at..]).show;
            joined.feed(&rest);
            assert_eq!([first, rest].concat(), shown, "cut at {at}");
            assert_eq!(seen(&whole), seen(&joined), "cut at {at}");
            assert_eq!(joined.title(), "a title");
        }
    }

    #[test]
    fn a_new_size_wraps_again_and_joins_the_same() {
        let mut s = Screen::new(40, 10);
        s.feed(format!("{LINK}\r\n> ").as_bytes());
        s.resize(100, 30);
        same_after_join(&mut s, b"x");
        s.resize(24, 6);
        same_after_join(&mut s, b"y");
    }

    /// Real recordings of a program, joined after every read: `GITHOST_RECORDINGS`, a folder of
    /// `*<columns>.raw`, whose marks (`\\0CUTn\\0`) are left out.
    #[test]
    fn recordings_come_back_wherever_they_are_joined() {
        let Ok(folder) = std::env::var("GITHOST_RECORDINGS") else {
            eprintln!("skipped: GITHOST_RECORDINGS names no folder");
            return;
        };
        for f in std::fs::read_dir(folder).unwrap().flatten() {
            let name = f.file_name().to_string_lossy().to_string();
            let Some(stem) = name.strip_suffix(".raw") else {
                continue;
            };
            let cols: u16 = stem.rsplit('-').next().unwrap().parse().unwrap();
            let raw = std::fs::read(f.path()).unwrap();
            let bytes: Vec<u8> = raw
                .split(|b| *b == 0)
                .filter(|p| !p.starts_with(b"CUT"))
                .collect::<Vec<_>>()
                .concat();
            let mut s = Screen::new(cols, 40);
            let (mut links, mut copies) = (0, 0);
            for piece in bytes.chunks(97) {
                let show = s.feed(piece).show;
                copies += show.windows(5).filter(|w| w == b"\x1b]52;").count();
                same_after_join(&mut s, b"");
                let again = s.redraw();
                assert!(
                    !again.windows(5).any(|w| w == b"\x1b]52;"),
                    "a copy came again"
                );
                links = links.max(again.windows(4).filter(|w| w == b"\x1b]8;").count());
            }
            let modes = s.term.mode();
            eprintln!(
                "{name}: {} bytes, {links} link marks, {copies} copies, paste {}, focus {}",
                bytes.len(),
                modes.contains(TermMode::BRACKETED_PASTE),
                modes.contains(TermMode::FOCUS_IN_OUT)
            );
        }
    }

    #[test]
    fn a_panic_over_a_screen_says_nothing_of_it() {
        assert_eq!(quietly(|| 1), Some(1));
        let got: Option<()> = quietly(|| panic!("the code is s3cret"));
        assert!(got.is_none());
    }
}
