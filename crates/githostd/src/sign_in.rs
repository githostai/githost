//! What a person meets as `githost-runner` starts, on their computer and in a codespace alike: Claude
//! Code's own sign-in, opened where nobody is signed in, and the line that says agents can start.

/// What githost-runner says once agents can start here.
pub const STANDS_BY: &str = "Standing by for your agents. Ctrl-C to stop.";

/// What a codespace adds to it, where closing the page is what people wonder about. Here, with what
/// runner.rs says on every system, since `standing_by` is only built where there are Unix sockets.
pub const GOES_ON: &str = "It goes on when you close this page or your laptop.";

/// How a codespace's githost-runner tells the one in front of it that it was stopped from its page.
pub const STOPPED_ELSEWHERE: &str = "stopped, from its page";

/// How long somebody has been signed in before a sign-in still open here is taken as left behind. One finished here
/// is saved before Claude Code is done with it, so it's given the time to end by itself.
#[cfg(unix)]
const LEFT_BEHIND: std::time::Duration = std::time::Duration::from_secs(10);

/// Claude Code's own sign-in, at this terminal, until it ends or is skipped. Whether anybody is signed in
/// after it is the caller's to ask. An error is that it couldn't be run. Once `over` says so, it's ended: with
/// githost-runner gone, nothing should be left reading this terminal. So it is once somebody has signed in from
/// another terminal, by `signed_in`, since agents wait for this one to end. Not on Windows, where nothing puts the
/// console back as it was.
pub fn open(
    claude: &str,
    over: impl Fn() -> bool,
    signed_in: impl Fn() -> bool,
) -> std::io::Result<()> {
    // One line: under a codespace's page the terminal is six rows high, and Claude's own words and link fill the rest.
    crate::say!(
        "Sign in to Claude first: your agents here work on it. For other ways, run `claude` and choose /login. Ctrl-C skips this."
    );
    // Ended from here, it may not put the terminal back as it was.
    #[cfg(unix)]
    let as_it_was = crate::ssh_shell::Terminal::new(|_| ()).ok();
    #[cfg(unix)]
    let left_behind = lasting(signed_in, LEFT_BEHIND);
    #[cfg(windows)]
    let left_behind = {
        let _ = signed_in;
        || false
    };
    let mut elsewhere = false;
    let ran = passing_over_ctrl_c(|| {
        let mut login = std::process::Command::new(claude)
            .args(["auth", "login"])
            .spawn()?;
        while login.try_wait()?.is_none() {
            elsewhere = left_behind();
            if elsewhere || over() {
                end(&mut login)?;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        Ok(())
    });
    #[cfg(unix)]
    drop(as_it_was);
    println!();
    if elsewhere {
        crate::say!("Signed in to Claude from another terminal.");
    }
    ran
}

/// Asked to end, so it can put away what it has open, and killed if it hasn't in two seconds.
fn end(login: &mut std::process::Child) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        // SAFETY: a signal to a child that hasn't been waited for, so its id is still its own.
        unsafe { libc::kill(login.id() as i32, libc::SIGTERM) };
        for _ in 0..20 {
            if login.try_wait()?.is_some() {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }
    let _ = login.kill();
    login.wait()?;
    Ok(())
}

/// Whether `so` has held for `long`, asking it once a second.
#[cfg(unix)]
fn lasting(so: impl Fn() -> bool, long: std::time::Duration) -> impl Fn() -> bool {
    use std::time::{Duration, Instant};
    let asked = std::cell::Cell::new(None::<Instant>);
    let since = std::cell::Cell::new(None::<Instant>);
    move || {
        if asked
            .get()
            .is_none_or(|t| t.elapsed() >= Duration::from_secs(1))
        {
            asked.set(Some(Instant::now()));
            since.set(so().then(|| since.get().unwrap_or_else(Instant::now)));
        }
        since.get().is_some_and(|t| t.elapsed() >= long)
    }
}

/// Run `f`, in which Ctrl-C is for the program it runs at this terminal, and not for this one.
fn passing_over_ctrl_c<T>(f: impl FnOnce() -> T) -> T {
    #[cfg(unix)]
    {
        // A handler, where ignoring the signal would have the program started ignore it too.
        extern "C" fn pass(_: libc::c_int) {}
        // SAFETY: the handler does nothing, and what was there is put back.
        let was = unsafe { libc::signal(libc::SIGINT, pass as *const () as libc::sighandler_t) };
        let done = f();
        unsafe { libc::signal(libc::SIGINT, was) };
        done
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Console::{
            CTRL_BREAK_EVENT, CTRL_C_EVENT, SetConsoleCtrlHandler,
        };
        unsafe extern "system" fn pass(event: u32) -> windows_sys::core::BOOL {
            i32::from(event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT)
        }
        // SAFETY: the handler touches nothing, and is taken off again.
        unsafe { SetConsoleCtrlHandler(Some(pass), 1) };
        let done = f();
        unsafe { SetConsoleCtrlHandler(Some(pass), 0) };
        done
    }
}
