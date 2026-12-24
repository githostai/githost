//! What githostd asks of the system about processes, in one place for each kind of system: whether
//! one lives, and ending one. libc's calls on a Mac and Linux, Windows' own there.
//!
//! On Windows there's no signal to ask a process to finish: a process is ended outright
//! (`TerminateProcess`), as SIGKILL would. That is what githostd does with a session's process once
//! `claude stop` has had its chance, so nothing is lost by it.

/// Whether process `pid` is alive. One this user can't look into (another's) counts as alive. One that has ended
/// doesn't, even while its parent hasn't noticed (a zombie), which a parent that hangs never does.
pub fn alive(pid: i64) -> bool {
    if pid <= 0 {
        return false;
    }
    imp::alive(pid)
}

/// End process `pid` at once (SIGKILL; `TerminateProcess` on Windows). Nothing when it's gone.
pub fn kill(pid: i64) {
    if pid > 1 {
        imp::kill(pid);
    }
}

/// Ask process `pid` to finish (SIGTERM). Windows has no such request for a process without a
/// window, so there it's ended at once, as `kill`.
pub fn terminate(pid: i64) {
    if pid > 1 {
        imp::terminate(pid);
    }
}

/// Whether githostd runs as root (in a container, it may). Never on Windows, whose administrators
/// are another thing.
pub fn is_root() -> bool {
    #[cfg(unix)]
    {
        // SAFETY: geteuid has no preconditions.
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(windows)]
    {
        false
    }
}

#[cfg(unix)]
mod imp {
    pub fn alive(pid: i64) -> bool {
        let Ok(pid) = libc::pid_t::try_from(pid) else {
            return false;
        };
        // SAFETY: signal 0 only checks that the process exists.
        let found = unsafe { libc::kill(pid, 0) } == 0;
        (found && !ended(pid))
            || (!found && std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
    }

    /// Whether `pid`, which the system still lists, has ended and only waits for its parent.
    #[cfg(target_os = "macos")]
    fn ended(pid: libc::pid_t) -> bool {
        // SAFETY: zeroed bytes are a proc_bsdinfo, and the call writes no more than the size it's given.
        let got = unsafe {
            let mut info: libc::proc_bsdinfo = std::mem::zeroed();
            let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
            let into = (&raw mut info).cast();
            libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, into, size)
        };
        // A Mac has nothing to tell of one that has ended.
        got <= 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }

    /// Whether `pid`, which the system still lists, has ended and only waits for its parent.
    #[cfg(not(target_os = "macos"))]
    fn ended(pid: libc::pid_t) -> bool {
        // The state follows the closing parenthesis of the command's name.
        std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| {
            s.rsplit_once(')')
                .is_some_and(|(_, rest)| rest.trim_start().starts_with('Z'))
        })
    }

    fn signal(pid: i64, sig: libc::c_int) {
        if let Ok(pid) = libc::pid_t::try_from(pid) {
            // SAFETY: a signal to one process, by its id.
            unsafe { libc::kill(pid, sig) };
        }
    }

    pub fn kill(pid: i64) {
        signal(pid, libc::SIGKILL);
    }

    pub fn terminate(pid: i64) {
        signal(pid, libc::SIGTERM);
    }
}

#[cfg(windows)]
mod imp {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, GetLastError, HANDLE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
        TerminateProcess,
    };

    /// What GetExitCodeProcess says of a process still running.
    const STILL_ACTIVE: u32 = 259;

    /// A process handle, closed when dropped.
    struct Handle(HANDLE);

    impl Drop for Handle {
        fn drop(&mut self) {
            // SAFETY: a handle OpenProcess gave, closed once.
            unsafe { CloseHandle(self.0) };
        }
    }

    fn open(pid: i64, access: u32) -> Result<Handle, u32> {
        let Ok(pid) = u32::try_from(pid) else {
            return Err(0);
        };
        // SAFETY: OpenProcess takes plain values and returns a handle or null.
        let h = unsafe { OpenProcess(access, 0, pid) };
        if h.is_null() {
            // SAFETY: no preconditions.
            Err(unsafe { GetLastError() })
        } else {
            Ok(Handle(h))
        }
    }

    pub fn alive(pid: i64) -> bool {
        match open(pid, PROCESS_QUERY_LIMITED_INFORMATION) {
            Ok(h) => {
                let mut code = 0u32;
                // SAFETY: a live handle with query rights, and a place for the code.
                let ok = unsafe { GetExitCodeProcess(h.0, &mut code) } != 0;
                !ok || code == STILL_ACTIVE
            }
            Err(e) => e == ERROR_ACCESS_DENIED,
        }
    }

    pub fn kill(pid: i64) {
        if let Ok(h) = open(pid, PROCESS_TERMINATE) {
            // SAFETY: a live handle with terminate rights.
            unsafe { TerminateProcess(h.0, 1) };
        }
    }

    pub fn terminate(pid: i64) {
        kill(pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_child_lives_until_it_is_killed() {
        let mut c = if cfg!(windows) {
            std::process::Command::new("ping")
                .args(["-n", "30", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .spawn()
        } else {
            std::process::Command::new("sleep").arg("30").spawn()
        }
        .unwrap();
        let pid = i64::from(c.id());
        assert!(alive(pid));
        kill(pid);
        // Ended, though its parent (this) hasn't asked after it yet.
        let by = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while alive(pid) {
            assert!(
                std::time::Instant::now() < by,
                "{pid} still counts as alive"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        c.wait().unwrap();
        assert!(!alive(pid));
        assert!(!alive(0) && !alive(-1));
    }
}
