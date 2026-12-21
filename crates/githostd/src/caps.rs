//! What Linux capabilities a program githostd starts may have.
//!
//! A Cloudflare container under the Durable Object scheduling policy, which githost's use, gives every
//! process root's capabilities, whatever its user (program#474, 1393 and 1396). Two things follow:
//! - Bubblewrap, which Claude Code's sandbox runs commands in, refuses to start with capabilities it
//!   wasn't given as setuid ("Unexpected capabilities but not setuid").
//! - In a person's codespace, a file's mode keeps nothing from a process that has them: an agent's Claude
//!   Code could read the person's files with its own tools, outside the sandbox, and `sudo` to root. So
//!   there an agent's whole session has none, and can't get any back.
//!
//! Elsewhere (a Mac, Docker's default for a user who isn't root) there are none to drop, and dropping
//! changes nothing.

use std::process::Command;

/// How much of what githostd has a program it starts keeps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Caps {
    /// What githostd has: a person's computer, and an agent's own container, whose agent may `sudo`.
    Kept,
    /// Without the ambient ones, which every program would otherwise inherit, so a sandbox can start
    /// (a session under Remote Control, harness.rs `no_caps`). What's setuid still gains them.
    NoAmbient,
    /// None at all, and no-new-privileges, so nothing it starts, setuid or not, can have any: an agent's
    /// session in a person's codespace.
    None,
}

impl Caps {
    /// Whether a process's capabilities, as its `/proc/<pid>/status` says them, are more than this
    /// allows. No status (not Linux, or gone) is never more.
    pub fn exceeded_by(self, status: &str) -> bool {
        let set = |name: &str| {
            status
                .lines()
                .find_map(|l| l.strip_prefix(name))
                .is_some_and(|v| !v.trim().trim_start_matches('0').is_empty())
        };
        match self {
            Caps::Kept => false,
            Caps::NoAmbient => set("CapAmb:"),
            Caps::None => {
                set("CapAmb:")
                    || set("CapInh:")
                    || set("CapPrm:")
                    || set("CapEff:")
                    || status
                        .lines()
                        .find_map(|l| l.strip_prefix("NoNewPrivs:"))
                        .is_some_and(|v| v.trim() == "0")
            }
        }
    }

    /// Whether the process `pid` has more than this allows.
    pub fn exceeded_by_pid(self, pid: i64) -> bool {
        std::fs::read_to_string(format!("/proc/{pid}/status")).is_ok_and(|s| self.exceeded_by(&s))
    }
}

/// Set `c` to start with no more than `caps` allows. Linux's alone: elsewhere there are none.
#[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
pub fn limit(c: &mut Command, caps: Caps) {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;
        if caps == Caps::Kept {
            return;
        }
        // SAFETY: between fork and exec, only system calls, each async-signal-safe, and errno.
        unsafe {
            c.pre_exec(move || {
                drop_caps(caps == Caps::None).map_err(|()| std::io::Error::last_os_error())
            });
        }
    }
}

/// In the child, before exec. `all`: the bounding set too where it can, no-new-privileges, and the
/// process's own sets emptied.
#[cfg(target_os = "linux")]
fn drop_caps(all: bool) -> Result<(), ()> {
    // SAFETY: plain system calls on this process, with arguments the kernel checks.
    unsafe {
        if libc::prctl(
            libc::PR_CAP_AMBIENT,
            libc::PR_CAP_AMBIENT_CLEAR_ALL,
            0,
            0,
            0,
        ) != 0
        {
            return Err(());
        }
        if !all {
            return Ok(());
        }
        // Needs CAP_SETPCAP, which a container that gives root's capabilities gives too; without it
        // (Docker's default for a user who isn't root) there was nothing to drop, and no-new-privileges
        // below keeps anything setuid from gaining one.
        for cap in 0..64 {
            libc::prctl(libc::PR_CAPBSET_DROP, cap, 0, 0, 0);
        }
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err(());
        }
        let header = CapHeader {
            version: LINUX_CAPABILITY_VERSION_3,
            pid: 0,
        };
        let none = [CapData::default(); 2];
        if libc::syscall(libc::SYS_capset, &header, none.as_ptr()) != 0 {
            return Err(());
        }
    }
    Ok(())
}

/// The kernel's `__user_cap_header_struct` and `__user_cap_data_struct` (linux/capability.h), which the
/// libc crate doesn't have.
#[cfg(target_os = "linux")]
#[repr(C)]
struct CapHeader {
    version: u32,
    pid: libc::c_int,
}

#[cfg(target_os = "linux")]
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct CapData {
    effective: u32,
    permitted: u32,
    inheritable: u32,
}

#[cfg(target_os = "linux")]
const LINUX_CAPABILITY_VERSION_3: u32 = 0x2008_0522;

#[cfg(test)]
mod tests {
    use super::*;

    const ROOTS: &str = "CapInh:\t00000000abac35fb\nCapPrm:\t00000000abac35fb\nCapEff:\t00000000abac35fb\nCapBnd:\t00000000abac35fb\nCapAmb:\t00000000abac35fb\nNoNewPrivs:\t0\n";
    const BARE: &str = "CapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapBnd:\t000001ffffffffff\nCapAmb:\t0000000000000000\nNoNewPrivs:\t1\n";

    #[test]
    fn a_status_says_whether_it_has_more_than_allowed() {
        assert!(Caps::None.exceeded_by(ROOTS));
        assert!(Caps::NoAmbient.exceeded_by(ROOTS));
        assert!(!Caps::Kept.exceeded_by(ROOTS));
        // A full bounding set is nothing to have, with no-new-privileges and nothing permitted.
        assert!(!Caps::None.exceeded_by(BARE));
        assert!(Caps::None.exceeded_by(&BARE.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0")));
        assert!(!Caps::None.exceeded_by(""));
    }

    /// What a program started under each has, as its own status says. Linux alone has these.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_program_started_with_none_has_none_and_cant_gain_any() {
        let status = |caps| {
            let mut c = Command::new("cat");
            c.arg("/proc/self/status");
            limit(&mut c, caps);
            String::from_utf8(c.output().unwrap().stdout).unwrap()
        };
        let bare = status(Caps::None);
        assert!(!Caps::None.exceeded_by(&bare), "{bare}");
        assert!(bare.contains("NoNewPrivs:\t1"), "{bare}");
        assert!(!Caps::NoAmbient.exceeded_by(&status(Caps::NoAmbient)));
    }
}
