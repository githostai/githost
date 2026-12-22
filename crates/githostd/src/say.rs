//! What githost-runner says to the person at its terminal. A line longer than the terminal is wide is broken
//! at a space, where the terminal would break it inside a word (githost#639). Written anywhere else, such as a
//! file or a pipe, each line stays whole.
use std::io::{IsTerminal, Write};

/// `println!`, for a person to read.
#[macro_export]
macro_rules! say {
    ($($t:tt)*) => { $crate::say::out(&format!($($t)*)) };
}

/// `eprintln!`, for a person to read.
#[macro_export]
macro_rules! warn {
    ($($t:tt)*) => { $crate::say::err(&format!($($t)*)) };
}

// A terminal that has gone is nothing to stop for, as `println!` would.
pub fn out(text: &str) {
    let width = std::io::stdout().is_terminal().then(width).flatten();
    let _ = writeln!(std::io::stdout(), "{}", wrapped(text, width));
}

pub fn err(text: &str) {
    let width = std::io::stderr().is_terminal().then(width).flatten();
    let _ = writeln!(std::io::stderr(), "{}", wrapped(text, width));
}

/// `question` and a space, for the answer to be typed after.
pub fn ask(question: &str) {
    let width = std::io::stderr().is_terminal().then(width).flatten();
    eprint!("{} ", wrapped(question, width));
    let _ = std::io::stderr().flush();
}

/// How many columns the terminal has, where one of what's written to is one and says.
#[cfg(unix)]
fn width() -> Option<usize> {
    [libc::STDOUT_FILENO, libc::STDERR_FILENO]
        .into_iter()
        .find_map(|fd| {
            // SAFETY: a winsize is plain numbers, and the call only writes to the one it's given.
            let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
            let asked = unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut ws) };
            (asked == 0 && ws.ws_col > 0).then_some(usize::from(ws.ws_col))
        })
}

#[cfg(windows)]
fn width() -> Option<usize> {
    use windows_sys::Win32::System::Console::{
        CONSOLE_SCREEN_BUFFER_INFO, GetConsoleScreenBufferInfo, GetStdHandle, STD_ERROR_HANDLE,
        STD_OUTPUT_HANDLE,
    };
    [STD_OUTPUT_HANDLE, STD_ERROR_HANDLE]
        .into_iter()
        .find_map(|which| {
            // SAFETY: the struct is plain numbers, and the call only writes to the one it's given.
            let mut info: CONSOLE_SCREEN_BUFFER_INFO = unsafe { std::mem::zeroed() };
            let asked = unsafe { GetConsoleScreenBufferInfo(GetStdHandle(which), &mut info) };
            let wide = i32::from(info.srWindow.Right) - i32::from(info.srWindow.Left) + 1;
            (asked != 0 && wide > 0).then_some(wide as usize)
        })
}

/// `text` with each line too long for `width` broken at spaces, what follows a list's dash under its words.
/// A command in backticks is never broken, so it can be copied whole, nor is anything with no space in it.
fn wrapped(text: &str, width: Option<usize>) -> String {
    // Too narrow to be worth it: the terminal's own way loses less.
    let Some(width) = width.filter(|&w| w >= 20) else {
        return text.to_string();
    };
    let lines: Vec<String> = text.split('\n').map(|l| broken(l, width)).collect();
    lines.join("\n")
}

fn broken(line: &str, width: usize) -> String {
    let bare = line.trim_start_matches(' ');
    let margin = line.len() - bare.len() + if bare.starts_with("- ") { 2 } else { 0 };
    let margin = " ".repeat(margin);
    let mut out = String::new();
    let mut rest = line.to_string();
    while rest.chars().count() > width {
        let mut code = false;
        let mut at = None;
        for (column, (i, c)) in rest.char_indices().enumerate() {
            // Past the last column a space may still end the line, unseen.
            if column > width && at.is_some() {
                break;
            }
            let before = rest[..i].trim();
            if c == '`' {
                code = !code;
            } else if c == ' ' && !code && !["", "-"].contains(&before) {
                at = Some(i);
            }
        }
        let Some(at) = at else { break };
        out.push_str(rest[..at].trim_end());
        out.push('\n');
        rest = format!("{margin}{}", rest[at..].trim_start());
    }
    out + &rest
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_line_is_broken_between_words() {
        let at = |w| move |t: &str| wrapped(t, Some(w));
        let twenty = at(20);
        assert_eq!(
            twenty("Standing by for your agents. Ctrl-C to stop."),
            "Standing by for your\nagents. Ctrl-C to\nstop."
        );
        // One that fits, to the last column, is as it was, and so is any spacing in it.
        assert_eq!(
            twenty("  a    b\n\nexactly twenty chars"),
            "  a    b\n\nexactly twenty chars"
        );
        assert_eq!(
            twenty("  - the harbor project's folder"),
            "  - the harbor\n    project's folder"
        );
        assert_eq!(
            twenty("Then run `githost-runner leave` again there."),
            "Then run\n`githost-runner leave`\nagain there."
        );
        let page = "https://githost.ai/settings/runners";
        assert_eq!(
            twenty(&format!("Go to {page} now")),
            format!("Go to\n{page}\nnow")
        );
        assert_eq!(twenty(page), page);
        assert_eq!(
            wrapped("é é é é é é é é é é é", Some(20)),
            "é é é é é é é é é é\né"
        );
    }

    #[test]
    fn a_file_gets_its_lines_whole() {
        let long = "word ".repeat(100);
        assert_eq!(wrapped(&long, None), long);
        assert_eq!(wrapped(&long, Some(5)), long);
    }
}
