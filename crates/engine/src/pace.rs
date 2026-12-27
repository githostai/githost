//! How fast this machine works: a small fixed piece of work, timed. After two uploads running, githost/githost's
//! engine used two to three times the processor time a call for hours, and nothing in the log could say whether its
//! machine was slower or its calls had more to do (githost#411). The same work timed at each start, and beside slow
//! reads, says which.

use std::io::Read;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// How often a slow read's line has it timed beside it, at most: it takes the machine some milliseconds.
const EVERY: Duration = Duration::from_secs(60);
/// What's inflated each time, which is most of what reading a pack is.
const BYTES: usize = 4 << 20;

/// The processor time the calling thread has used, or zero where that can't be read.
pub(crate) fn thread_time() -> Duration {
    let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: a plain syscall that writes to a timespec of our own.
    let read = unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &raw mut t) };
    if read != 0 {
        return Duration::ZERO;
    }
    Duration::new(u64::try_from(t.tv_sec).unwrap_or(0), u32::try_from(t.tv_nsec).unwrap_or(0))
}

/// BYTES of the same made-up text at every start, deflated.
fn deflated() -> &'static [u8] {
    static D: OnceLock<Vec<u8>> = OnceLock::new();
    D.get_or_init(|| {
        let words = ["the ", "engine ", "reads ", "a pack ", "tree ", "commit ", "{ let x = ", "};\n"];
        let (mut text, mut n) = (Vec::with_capacity(BYTES + 16), 1u32);
        while text.len() < BYTES {
            // A fixed sequence, so the work is too.
            n = n.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            text.extend_from_slice(words[(n >> 29) as usize].as_bytes());
        }
        text.truncate(BYTES);
        let mut out = Vec::new();
        flate2::read::ZlibEncoder::new(&text[..], flate2::Compression::fast()).read_to_end(&mut out).ok();
        out
    })
}

/// The fixed work, done once: how long it took, how much of that this thread was on the processor, and the bytes it made.
fn timed() -> (Duration, Duration, u64) {
    let from = deflated();
    let (at, cpu) = (Instant::now(), thread_time());
    let made = std::io::copy(&mut flate2::read::ZlibDecoder::new(from), &mut std::io::sink()).unwrap_or(0);
    (at.elapsed(), thread_time().saturating_sub(cpu), made)
}

/// The processor's name, as Linux gives it.
fn processor() -> String {
    let info = std::fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
    info.lines().find_map(|l| l.strip_prefix("model name")).map_or("unnamed", |n| n.trim_start_matches([' ', '\t', ':'])).to_owned()
}

/// The machine's line. `when`: at a start, or beside what.
fn say(when: &str) {
    let (took, cpu, made) = timed();
    let cores = std::thread::available_parallelism().map_or(0, std::num::NonZero::get);
    eprintln!("machine: {when}, inflating {} MiB took {took:.1?}, {cpu:.1?} of it on the processor; {cores} cores, {}", made >> 20, processor());
}

/// Timed as the engine starts, off every request's path.
pub(crate) fn at_start() {
    std::thread::spawn(|| say("at the start"));
}

/// Timed beside a slow read, once in EVERY at most, on a thread of its own so that the read's reader doesn't wait for it.
pub(crate) fn beside_slow() {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    if due(&mut LAST.lock().unwrap_or_else(|e| e.into_inner()), Instant::now()) {
        std::thread::spawn(|| say("beside a slow read"));
    }
}

/// Whether it's time again, noting that it's done now if so.
fn due(last: &mut Option<Instant>, now: Instant) -> bool {
    let due = last.is_none_or(|at| now.duration_since(at) >= EVERY);
    if due {
        *last = Some(now);
    }
    due
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The work is whole and the same each time, and the thread's own time never passes the clock's by much.
    #[test]
    fn the_fixed_work_is_the_same_each_time() {
        let (took, cpu, made) = timed();
        assert_eq!(made, BYTES as u64);
        assert_eq!(timed().2, made);
        assert!(cpu > Duration::ZERO && cpu <= took + Duration::from_millis(5), "{cpu:?} of {took:?}");
    }

    #[test]
    fn slow_reads_have_it_timed_once_a_minute_at_most() {
        let (mut last, t) = (None, Instant::now());
        assert!(due(&mut last, t));
        assert!(!due(&mut last, t + EVERY / 2));
        assert!(due(&mut last, t + EVERY));
        assert!(!due(&mut last, t + EVERY + EVERY / 2));
    }
}
