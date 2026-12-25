//! Starting a program with nothing of this process's but what it's given.

/// The most descriptors looked at in a new program: a limit on open files can be in the millions, and githostd has far
/// fewer than this open.
const DESCRIPTORS: libc::c_int = 10_240;

/// A program to start: the one way githostd and what it runs a workflow's jobs with make a `Command` (each crate's
/// clippy.toml refuses any other).
///
/// The program gets its own input, output and errors, and nothing else that's open here. A pipe, a socket or a terminal
/// is marked private only after it's made (on a Mac each of them, on Linux what `openpty` opens), so a program started in
/// between kept it. githostd then waited on a pipe whose own program had ended, for as long as the other one ran, and a
/// clone never came (githost/githost#1091).
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    #[expect(clippy::disallowed_methods, reason = "this is where it's made")]
    let mut c = std::process::Command::new(program);
    // SAFETY: between fork and exec, `keep_private` makes only system calls that are safe there, and allocates nothing.
    unsafe {
        std::os::unix::process::CommandExt::pre_exec(&mut c, || {
            keep_private();
            Ok(())
        });
    }
    c
}

/// Marks everything this process has open above its errors to close as it becomes another program. For a child, between
/// fork and exec. Marked and not closed: Rust reports a program that couldn't start over one of them.
pub fn keep_private() {
    #[cfg(target_os = "linux")]
    // SAFETY: marks this process's own descriptors, and touches no memory. An older kernel refuses, and the loop does it.
    if unsafe {
        libc::syscall(
            libc::SYS_close_range,
            3u32,
            u32::MAX,
            libc::CLOSE_RANGE_CLOEXEC,
        )
    } == 0
    {
        return;
    }
    for fd in 3..DESCRIPTORS {
        // SAFETY: marks a descriptor of this process's, and refuses a number that isn't one.
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
}
