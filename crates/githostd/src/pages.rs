//! Reading files that are mapped into memory, as gix maps git's own, where the disk may fail to read them.
//!
//! A page of a mapped file that can't be read comes as a signal, SIGBUS, and not as an error: from a bad patch of disk,
//! or a file somebody cut shorter meanwhile. Unhandled, it ends the whole of githost-runner, with every agent it runs
//! (githost#993). [`read`] puts an empty page there instead, so that whatever is reading goes on to its end, and then
//! throws away what it made of it.
//!
//! gix reads a large index on threads of its own. A page that fails on one of those counts against every [`read`] under
//! way, since nothing says whose it was: one it wasn't is only read again. With no [`read`] under way, SIGBUS does what
//! it did before. So does one in githost-runner's own memory, which swap may fail to bring back, and in its own program,
//! which is mapped too: zeros in either would be wrong for every agent until it ends. A Mac doesn't say in time which it
//! is, so there only the program is told apart.
//!
//! **The empty page stays for as long as the file is mapped, and is read again with no signal.** So once a [`read`]
//! answers None, what it read is opened anew, and no two of them at once read through one mapping, such as one
//! `gix::Repository`: the second would never hear.

/// What `f` answers, or None where a page it read couldn't be: then it may have read zeros there, and nothing it says
/// holds. What it does meanwhile isn't undone, so before anything that lasts it asks [`failed`].
pub fn read<T>(f: impl FnOnce() -> T) -> Option<T> {
    imp::read(f)
}

/// What `f` answers, whichever pages it couldn't read: for one that checks what it reads some other way, as a git object
/// against its name. None where it panicked over one.
pub fn past<T>(f: impl FnOnce() -> T) -> Option<T> {
    imp::past(f)
}

/// Whether a page couldn't be read since the innermost [`read`] on this thread began.
pub fn failed() -> bool {
    imp::failed()
}

#[cfg(windows)]
mod imp {
    // Windows raises an exception, not a signal, and lets nobody cut a mapped file shorter.
    pub fn read<T>(f: impl FnOnce() -> T) -> Option<T> {
        Some(f())
    }

    pub fn past<T>(f: impl FnOnce() -> T) -> Option<T> {
        Some(f())
    }

    pub fn failed() -> bool {
        false
    }
}

#[cfg(unix)]
mod imp {
    use std::cell::Cell;
    use std::ops::Range;
    use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Threads inside [`read`].
    static READING: AtomicUsize = AtomicUsize::new(0);
    /// Pages that failed on other threads, ever.
    static ELSEWHERE: AtomicUsize = AtomicUsize::new(0);
    static PAGE: AtomicUsize = AtomicUsize::new(0);
    /// What SIGBUS did before.
    static BEFORE: OnceLock<Before> = OnceLock::new();

    /// Where this program and its libraries are in memory.
    static PROGRAM: OnceLock<Vec<Range<usize>>> = OnceLock::new();

    /// How many times in a row a Mac's page is put in place.
    const MOST: u32 = 10_000;

    struct Before(libc::sigaction);
    // SAFETY: plain values, only ever read.
    unsafe impl Send for Before {}
    // SAFETY: as above.
    unsafe impl Sync for Before {}

    thread_local! {
        static DEPTH: Cell<usize> = const { Cell::new(0) };
        static FAILED: Cell<bool> = const { Cell::new(false) };
        /// [`ELSEWHERE`] as the innermost [`read`] began.
        static BEGAN: Cell<usize> = const { Cell::new(0) };
        /// The page last put in place, and how many times in a row. Most often that's the same file mapped again where it
        /// was, as gix does each time it's asked for an object. Linux says whether it is ([`in_a_file`]). On a Mac, one
        /// that goes on and on isn't a page this can mend.
        static LAST: Cell<(usize, u32)> = const { Cell::new((0, 0)) };
    }

    /// Leaves a [`read`] however it ends, with what the one around it knew: a page that failed here failed there too.
    struct Inside {
        was: bool,
        began: usize,
    }

    impl Inside {
        fn new() -> Inside {
            READING.fetch_add(1, Ordering::SeqCst);
            DEPTH.set(DEPTH.get() + 1);
            LAST.set((0, 0));
            Inside {
                was: FAILED.replace(false),
                began: BEGAN.replace(ELSEWHERE.load(Ordering::SeqCst)),
            }
        }
    }

    impl Drop for Inside {
        fn drop(&mut self) {
            DEPTH.set(DEPTH.get() - 1);
            // One around it began before, so it sees all that failed elsewhere by its own count.
            BEGAN.set(self.began);
            // The outermost starts afresh each time, as nobody asks between.
            FAILED.set(DEPTH.get() > 0 && (self.was || FAILED.get()));
            READING.fetch_sub(1, Ordering::SeqCst);
        }
    }

    pub fn failed() -> bool {
        FAILED.get() || (DEPTH.get() > 0 && BEGAN.get() != ELSEWHERE.load(Ordering::SeqCst))
    }

    pub fn read<T>(f: impl FnOnce() -> T) -> Option<T> {
        past(|| {
            let out = f();
            (!failed()).then_some(out)
        })
        .flatten()
    }

    pub fn past<T>(f: impl FnOnce() -> T) -> Option<T> {
        install();
        let _inside = Inside::new();
        match catch_unwind(AssertUnwindSafe(f)) {
            Ok(out) => Some(out),
            // Zeros where something else was expected.
            Err(_) if failed() => None,
            Err(panic) => resume_unwind(panic),
        }
    }

    /// Whether a SIGBUS of this kind is a page that isn't to be had, past a file's end or as its disk can't read it.
    /// Linux says another when memory itself failed. A Mac calls every one an address that isn't aligned.
    fn is_a_files(code: libc::c_int) -> bool {
        code == libc::BUS_ADRERR || (cfg!(target_os = "macos") && code == libc::BUS_ADRALN)
    }

    /// From the kernel's list: every file that some part of runs, whole.
    #[cfg(not(target_os = "macos"))]
    fn program() -> Vec<Range<usize>> {
        let maps = std::fs::read_to_string("/proc/self/maps").unwrap_or_default();
        let all: Vec<(Range<usize>, bool, &str)> = maps
            .lines()
            .filter_map(|l| {
                let mut words = l.split_ascii_whitespace();
                let (from, to) = words.next()?.split_once('-')?;
                let runs = words.next()?.contains('x');
                let hex = |n| usize::from_str_radix(n, 16).ok();
                Some((hex(from)?..hex(to)?, runs, words.nth(3)?))
            })
            .collect();
        all.iter()
            .filter(|(_, _, file)| all.iter().any(|(_, runs, f)| *runs && f == file))
            .map(|(at, _, _)| at.clone())
            .collect()
    }

    /// Whether `at` is in a mapped file, by the kernel's list. Asked in the handler, so with nothing but system calls and
    /// its own stack: a line at a time is told by its numbers, `from-to perms offset dev inode`.
    #[cfg(not(target_os = "macos"))]
    fn in_a_file(at: usize) -> bool {
        // SAFETY: plain system calls, into room this function has.
        let maps = unsafe {
            libc::open(
                c"/proc/self/maps".as_ptr(),
                libc::O_RDONLY | libc::O_CLOEXEC,
            )
        };
        if maps < 0 {
            return false;
        }
        let mut some = [0u8; 1024];
        let (mut field, mut from, mut number, mut inside) = (0, 0usize, 0usize, false);
        let found = 'found: loop {
            // SAFETY: as above.
            let n = unsafe { libc::read(maps, some.as_mut_ptr().cast(), some.len()) };
            if n < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            if n <= 0 {
                break false;
            }
            for b in some.iter().take(n as usize) {
                match (field, *b) {
                    (_, b'\n') => (field, number) = (0, 0),
                    (0, b'-') => (from, number) = (number, 0),
                    (0, b' ') => {
                        inside = (from..number).contains(&at);
                        (field, number) = (1, 0);
                    }
                    // Memory of its own has no file, and so no inode.
                    (4, b' ') => {
                        if inside {
                            break 'found number != 0;
                        }
                        field = 5;
                    }
                    (1..=3, b' ') => (field, number) = (field + 1, 0),
                    (0 | 4, digit) => {
                        let digit = (digit as char).to_digit(16).unwrap_or(0) as usize;
                        number = number.wrapping_mul(16).wrapping_add(digit);
                    }
                    _ => {}
                }
            }
        };
        // SAFETY: opened above.
        unsafe { libc::close(maps) };
        found
    }

    /// A Mac has no such list to read in a handler.
    #[cfg(target_os = "macos")]
    fn in_a_file(_: usize) -> bool {
        true
    }

    /// The program alone: a Mac's own libraries are on a disk of their own.
    #[cfg(target_os = "macos")]
    fn program() -> Vec<Range<usize>> {
        unsafe extern "C" {
            static _mh_execute_header: u8;
            fn getsegmentdata(
                of: *const u8,
                name: *const libc::c_char,
                size: *mut libc::c_ulong,
            ) -> *const u8;
        }
        [c"__TEXT", c"__DATA_CONST", c"__DATA", c"__LINKEDIT"]
            .iter()
            .filter_map(|name| {
                let mut size = 0;
                // SAFETY: the header the linker gives every program, a name that ends in a zero, and room for the size.
                let at = unsafe {
                    getsegmentdata(&raw const _mh_execute_header, name.as_ptr(), &mut size)
                };
                (!at.is_null()).then(|| at as usize..at as usize + size as usize)
            })
            .collect()
    }

    fn install() {
        PROGRAM.get_or_init(program);
        BEFORE.get_or_init(|| {
            // SAFETY: plain calls into libc, with a zeroed sigaction, which is a valid one, filled in before it's used.
            unsafe {
                PAGE.store(libc::sysconf(libc::_SC_PAGESIZE) as usize, Ordering::SeqCst);
                let mut now: libc::sigaction = std::mem::zeroed();
                let mut before: libc::sigaction = std::mem::zeroed();
                now.sa_sigaction = on_bus as *const () as libc::sighandler_t;
                // On the stack Rust gives each thread for signals, as Rust's own handler is.
                now.sa_flags = libc::SA_SIGINFO | libc::SA_ONSTACK;
                libc::sigemptyset(&mut now.sa_mask);
                libc::sigaction(libc::SIGBUS, std::ptr::null(), &mut before);
                let before = Before(before);
                libc::sigaction(libc::SIGBUS, &now, std::ptr::null_mut());
                before
            }
        });
    }

    /// The empty page goes where the one that failed was, for as long as the file stays mapped: unmapping the file takes
    /// it too. Everything called here is a system call, or a value set before.
    extern "C" fn on_bus(_: libc::c_int, info: *mut libc::siginfo_t, _: *mut libc::c_void) {
        // SAFETY: the kernel gives a valid siginfo. The page mapped over is one that couldn't be read.
        unsafe {
            // Reading goes on where it was, and may be about to look at errno.
            let errno = errno();
            let was = *errno;
            let at = (*info).si_addr() as usize;
            if is_a_files((*info).si_code)
                && READING.load(Ordering::SeqCst) > 0
                && PROGRAM
                    .get()
                    .is_some_and(|own| own.iter().all(|r| !r.contains(&at)))
                && in_a_file(at)
            {
                let size = PAGE.load(Ordering::SeqCst);
                let page = at & !(size - 1);
                let times = match LAST.get() {
                    (last, times) if last == page => times.saturating_add(1),
                    _ => 1,
                };
                LAST.set((page, times));
                if page != 0 && (cfg!(not(target_os = "macos")) || times < MOST) {
                    let put = libc::mmap(
                        page as *mut libc::c_void,
                        size,
                        libc::PROT_READ,
                        libc::MAP_PRIVATE | libc::MAP_ANON | libc::MAP_FIXED,
                        -1,
                        0,
                    );
                    if put != libc::MAP_FAILED {
                        if DEPTH.get() > 0 {
                            FAILED.set(true);
                        } else {
                            ELSEWHERE.fetch_add(1, Ordering::SeqCst);
                        }
                        *errno = was;
                        return;
                    }
                }
            }
            // Not ours: as before, and what failed fails again on return.
            match BEFORE.get() {
                Some(before) => libc::sigaction(libc::SIGBUS, &before.0, std::ptr::null_mut()),
                None => libc::raise(libc::SIGKILL),
            };
            *errno = was;
        }
    }

    unsafe fn errno() -> *mut libc::c_int {
        // SAFETY: each answers this thread's own errno, which lives as long as it does.
        #[cfg(target_os = "linux")]
        return unsafe { libc::__errno_location() };
        #[cfg(not(target_os = "linux"))]
        return unsafe { libc::__error() };
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::fd::AsRawFd;

        /// Mapped past the end of its file: reading it is a SIGBUS, as on a disk that can't read it.
        fn cut() -> &'static [u8] {
            const LEN: usize = 1 << 18;
            let dir = crate::util::TestDir::new("pages");
            let path = dir.join("cut");
            std::fs::write(&path, "short").unwrap();
            let file = std::fs::File::open(&path).unwrap();
            // SAFETY: a new mapping of an open file, never unmapped.
            let at = unsafe {
                libc::mmap(
                    std::ptr::null_mut(),
                    LEN,
                    libc::PROT_READ,
                    libc::MAP_PRIVATE,
                    file.as_raw_fd(),
                    0,
                )
            };
            assert_ne!(at, libc::MAP_FAILED);
            // SAFETY: mapped above, for good, and past any page the file has.
            unsafe { std::slice::from_raw_parts(at.cast::<u8>().add(LEN / 2), LEN / 2) }
        }

        fn sum(of: &[u8]) -> u64 {
            of.iter()
                // SAFETY: a plain read through a reference, which the compiler may not leave out.
                .map(|b| u64::from(unsafe { std::ptr::read_volatile(b) }))
                .sum()
        }

        /// Zeros in place of a constant would stay for as long as githost-runner runs.
        #[test]
        fn the_programs_own_pages_are_left_alone() {
            static ONE: [u8; 4] = *b"text";
            let own = program();
            let has = |at: usize| own.iter().any(|r| r.contains(&at));
            assert!(has(ONE.as_ptr() as usize) && has(program as *const () as usize));
            assert!(!has(cut().as_ptr() as usize));
            let own = Box::new(1);
            let own = std::ptr::from_ref(own.as_ref()) as usize;
            assert!(!has(own));
            assert!(in_a_file(cut().as_ptr() as usize));
            assert_eq!(in_a_file(own), cfg!(target_os = "macos"));
        }

        /// gix maps a loose object each time it's asked for it, most often where it was the last time.
        #[test]
        fn a_file_mapped_again_where_it_was_fails_as_the_first_time() {
            let dir = crate::util::TestDir::new("pages-again");
            std::fs::write(dir.join("cut"), "short").unwrap();
            let file = std::fs::File::open(dir.join("cut")).unwrap();
            const LEN: usize = 1 << 18;
            let again = |at: *mut libc::c_void| {
                let there = if at.is_null() { 0 } else { libc::MAP_FIXED };
                // SAFETY: a new mapping of an open file, or one in place of the last, which nothing holds.
                let at = unsafe {
                    let how = libc::MAP_PRIVATE | there;
                    libc::mmap(at, LEN, libc::PROT_READ, how, file.as_raw_fd(), 0)
                };
                assert_ne!(at, libc::MAP_FAILED);
                // SAFETY: mapped just now, and not again until this is read.
                sum(unsafe { std::slice::from_raw_parts(at.cast::<u8>().add(LEN / 2), 1) });
                at
            };
            let past = past(|| {
                let first = again(std::ptr::null_mut());
                (0..20).fold(first, |at, _| again(at));
                failed()
            });
            assert_eq!(past, Some(true));
        }

        #[test]
        fn a_page_that_cannot_be_read_costs_only_what_read_it() {
            assert_eq!(read(|| sum(&[1, 2])), Some(3));
            assert_eq!(read(|| sum(cut())), None);
            // One around it can't stand on it either, and the next starts afresh.
            assert_eq!(read(|| read(|| sum(cut())).is_none()), None);
            assert_eq!(read(failed), Some(false));
            // One that checks for itself goes on, and what it did right stands.
            assert_eq!(
                past(|| {
                    let bad = read(|| sum(cut()));
                    (bad, failed(), sum(&[1, 2]))
                }),
                Some((None, true, 3))
            );
            // Garbage may make a reader panic; a panic of its own is still one.
            assert_eq!(
                read(|| assert_eq!(sum(cut()), 1, "not what was there")),
                None
            );
            assert!(catch_unwind(|| read(|| panic!("its own"))).is_err());
            assert_eq!(read(|| 1), Some(1));
            // On a thread of the reader's own, as gix reads a large index.
            let there = || std::thread::scope(|s| s.spawn(|| sum(cut())).join().unwrap());
            assert_eq!(read(there), None);
            assert_eq!(read(|| read(there).is_none()), None);
        }
    }
}
