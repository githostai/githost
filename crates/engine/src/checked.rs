//! What the engine stores in R2, checked to be what it sent. A body can arrive through a Container's
//! outbound intercept with its right length and its bytes out of place (githost/githost#423), so
//! each one states its hash.
//!
//! Its SHA-256 follows it, as its last `TAIL` bytes (`x-githost-tail: sha256`). After it rather than
//! in a header because a push goes up while it arrives, and a flight while it's read from its file,
//! so neither is read twice. The egress (apps/engine/src/egress.ts) holds back the body's end until
//! the SHA-256 matches, so a put of a body that changed never finishes. It takes the body's MD5 as it
//! streams by and compares it with the ETag of what R2 stored, which is how R2 makes one; a part's
//! answer carries that MD5 (`answered_part`), for the ETag its upload's completion must have. A body
//! like this is a POST where a PUT is the body alone, so an egress that doesn't know of the hash
//! refuses it and never stores it as part of the object.
//!
//! This guards against damage, not against anyone who means harm: both ends are githost's.

use md5::Md5;
use sha2::{Digest, Sha256};
use std::io::Read;

use crate::Res;

/// The hash after a body: its SHA-256.
pub(crate) const TAIL: u64 = 32;
/// Says what follows a body: its SHA-256 alone.
const TAIL_SAID: (&str, &str) = ("x-githost-tail", "sha256");
/// On the egress's refusal of a body that changed on its way: the hash of what arrived.
const CHANGED: &str = "x-githost-changed";
/// The ETag an object put in parts must have once it's complete.
const ETAG: &str = "x-githost-etag";
/// Times a body is sent before its write fails. Damage passes, so a second try nearly always lands.
pub(crate) const TRIES: u32 = 4;

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The ETag R2 gives an object completed from parts of these MD5s (R2's docs, "Upload objects").
pub(crate) fn etag_of(parts: &[[u8; 16]]) -> String {
    let mut h = Md5::new();
    for p in parts {
        h.update(p);
    }
    format!("{}-{}", hex(&h.finalize()), parts.len())
}

/// `len` bytes of `inner`, then their hash. An `inner` that ends before them is an error, so a
/// body cut short is never followed by a hash that would make it whole.
struct Hashed<R> {
    inner: R,
    left: u64,
    sha256: Sha256,
    tail: Option<([u8; TAIL as usize], usize)>,
}

impl<R: Read> Hashed<R> {
    fn new(inner: R, len: u64) -> Self {
        Hashed {
            inner,
            left: len,
            sha256: Sha256::new(),
            tail: None,
        }
    }

    /// The hash sent; None while the body isn't all read.
    fn sent(&self) -> Option<&[u8; TAIL as usize]> {
        self.tail.as_ref().map(|(t, _)| t)
    }
}

impl<R: Read> Read for Hashed<R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.left > 0 && !out.is_empty() {
            let most = out
                .len()
                .min(usize::try_from(self.left).unwrap_or(usize::MAX));
            let n = self.inner.read(&mut out[..most])?;
            if n == 0 {
                return Err(std::io::ErrorKind::UnexpectedEof.into());
            }
            self.sha256.update(&out[..n]);
            self.left -= n as u64;
            return Ok(n);
        }
        if self.left > 0 {
            return Ok(0);
        }
        let sha256 = &mut self.sha256;
        let (tail, at) = self
            .tail
            .get_or_insert_with(|| (sha256.finalize_reset().into(), 0));
        let n = out.len().min(tail.len() - *at);
        out[..n].copy_from_slice(&tail[*at..*at + n]);
        *at += n;
        Ok(n)
    }
}

/// What arrived, or what R2 made of it, isn't what was sent, and isn't stored.
#[derive(Debug, Clone)]
pub(crate) struct Changed {
    what: String,
    len: u64,
}

impl std::fmt::Display for Changed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} ({} bytes) arrived in storage changed, so it wasn't stored; try again",
            self.what, self.len
        )
    }
}

impl std::error::Error for Changed {}

/// `Changed` each of the TRIES times it was sent: a caller that tries a failed write again doesn't try
/// this one (`given_up`).
#[derive(Debug)]
pub(crate) struct KeptChanging(Changed);

impl std::fmt::Display for KeptChanging {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} (sent {TRIES} times)", self.0)
    }
}

impl std::error::Error for KeptChanging {}

/// Whether `e` is a write already sent as often as it's worth, itself or as the io error an `Upload`
/// passes it on in.
pub(crate) fn given_up(e: &(dyn std::error::Error + Send + Sync + 'static)) -> bool {
    e.is::<KeptChanging>()
        || e.downcast_ref::<std::io::Error>()
            .and_then(std::io::Error::get_ref)
            .is_some_and(|e| e.is::<KeptChanging>())
}

/// A response of the egress, if it took what was sent. `Changed`, its size and hashes logged, when
/// it arrived as something else; any other refusal as ureq itself says it.
fn taken(
    what: &str,
    len: u64,
    sent: &str,
    res: ureq::http::Response<ureq::Body>,
) -> Res<ureq::http::Response<ureq::Body>> {
    if let Some(got) = res.headers().get(CHANGED) {
        eprintln!(
            "arrived changed: {what}, {len} bytes, sent {sent}, arrived {}",
            got.to_str().unwrap_or("?")
        );
        return Err(Box::new(Changed {
            what: what.to_owned(),
            len,
        }));
    }
    let status = res.status();
    if status.is_success() {
        Ok(res)
    } else {
        Err(ureq::Error::StatusCode(status.as_u16()).into())
    }
}

/// Complete an object put in parts at `to` (a POST, its credentials on it), the parts named in `body`,
/// as one R2 makes of parts of these MD5s: `Changed`, and nothing stored, if it made something else.
pub(crate) fn complete(
    what: &str,
    to: ureq::RequestBuilder<ureq::typestate::WithBody>,
    len: u64,
    md5s: &[[u8; 16]],
    body: &[u8],
) -> Res<()> {
    let etag = etag_of(md5s);
    let res = to
        .config()
        .http_status_as_error(false)
        .build()
        .header("content-type", "application/json")
        .header(ETAG, &etag)
        .send(body)?;
    taken(what, len, &format!("etag {etag}"), res).map(drop)
}

/// Send `len` bytes of `body` to `to` (a POST, its credentials on it), their hash after them, once.
/// → the answer's text.
pub(crate) fn send_once(
    what: &str,
    to: ureq::RequestBuilder<ureq::typestate::WithBody>,
    len: u64,
    body: impl Read,
) -> Res<String> {
    let mut body = Hashed::new(body, len);
    let res = to
        .config()
        .http_status_as_error(false)
        .build()
        .header("content-length", &(len + TAIL).to_string())
        .header(TAIL_SAID.0, TAIL_SAID.1)
        .send(ureq::SendBody::from_reader(&mut body))?;
    let sent = body.sent().map_or_else(
        || "only part of it".to_owned(),
        |t| format!("sha256 {}", hex(t)),
    );
    let text = taken(what, len, &sent, res)?.body_mut().read_to_string()?;
    // Taken, so it was all sent.
    body.sent()
        .ok_or("the egress answered before the whole body was sent")?;
    Ok(text)
}

/// A part's answer (`{partNumber, etag, md5}`) → it, for the completion, and the MD5 the egress took
/// of what arrived, for `etag_of`.
pub(crate) fn answered_part(text: &str) -> Res<(serde_json::Value, [u8; 16])> {
    let part: serde_json::Value = serde_json::from_str(text)?;
    let said = part
        .get("md5")
        .and_then(serde_json::Value::as_str)
        .ok_or("a part answered without its MD5")?;
    if said.len() != 32 || !said.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("a part answered with an MD5 of {said:?}").into());
    }
    let md5 = std::array::from_fn(|i| {
        u8::from_str_radix(&said[i * 2..i * 2 + 2], 16).unwrap_or_default()
    });
    Ok((part, md5))
}

/// `send`, again while what it sent arrives changed, at most TRIES times in all. Any other failure is
/// the caller's, at once.
pub(crate) fn until_whole<T>(mut send: impl FnMut() -> Res<T>) -> Res<T> {
    let mut n = 1;
    loop {
        match send() {
            Err(e) => match e.downcast_ref::<Changed>() {
                Some(_) if n < TRIES => n += 1,
                Some(c) => return Err(Box::new(KeptChanging(c.clone()))),
                None => return Err(e),
            },
            ok => return ok,
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn changed() -> Changed {
        Changed {
            what: "k".into(),
            len: 1,
        }
    }

    /// What an egress stores of a `body` it's sent: the bytes before their hash, which matches them.
    pub(crate) fn whole(mut body: Vec<u8>) -> Vec<u8> {
        let tail = body.split_off(body.len() - TAIL as usize);
        assert!(
            tail[..] == Sha256::digest(&body)[..],
            "the hash after a body is its own"
        );
        body
    }

    /// A part's answer as the egress gives it, with the MD5 of what arrived.
    pub(crate) fn part_answer(n: &str, stored: &[u8]) -> String {
        format!(
            r#"{{"partNumber":{n},"etag":"e{n}","md5":"{}"}}"#,
            hex(&Md5::digest(stored))
        )
    }

    #[test]
    fn a_body_is_followed_by_its_hash_however_its_read() {
        let body: Vec<u8> = (0..10_007u32).map(|i| (i * 7 % 251) as u8).collect();
        let want = [&body[..], &Sha256::digest(&body)[..]].concat();
        for step in [1, 47, 4096, 100_000] {
            let mut h = Hashed::new(&body[..], body.len() as u64);
            let (mut got, mut buf) = (Vec::new(), vec![0; step]);
            loop {
                let n = h.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                got.extend_from_slice(&buf[..n]);
            }
            assert!(got == want, "read {step} at a time");
        }
    }

    #[test]
    fn a_body_that_ends_early_is_never_followed_by_its_hash() {
        let mut h = Hashed::new(&b"PACK"[..], 5);
        let mut got = Vec::new();
        assert_eq!(
            h.read_to_end(&mut got).unwrap_err().kind(),
            std::io::ErrorKind::UnexpectedEof
        );
        assert_eq!(got, b"PACK");
        assert!(h.sent().is_none());
    }

    #[test]
    fn a_part_answer_gives_its_md5_and_one_without_a_whole_md5_is_refused() {
        let (part, md5) = answered_part(
            r#"{"partNumber":2,"etag":"x","md5":"bce6bf66aeb76c7040fdd5f4eccb78e6"}"#,
        )
        .unwrap();
        assert_eq!(hex(&md5), "bce6bf66aeb76c7040fdd5f4eccb78e6");
        assert_eq!(part["partNumber"], 2);
        for bad in [
            r#"{"partNumber":2,"etag":"x"}"#,
            r#"{"md5":"bce6"}"#,
            r#"{"md5":"+ce6bf66aeb76c7040fdd5f4eccb78e6"}"#,
            r#"{"md5":"bce6bf66aeb76c7040fdd5f4eccb78é"}"#,
        ] {
            assert!(answered_part(bad).is_err(), "{bad}");
        }
    }

    /// Cloudflare's own example of a two-part object's ETag (R2's docs, "Upload objects").
    #[test]
    fn an_etag_from_parts_is_the_one_r2_documents() {
        let part = |s: &str| -> [u8; 16] {
            std::array::from_fn(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).unwrap())
        };
        let parts = [
            part("bce6bf66aeb76c7040fdd5f4eccb78e6"),
            part("8165449fc15bbf43d3b674595cbcc406"),
        ];
        assert_eq!(etag_of(&parts), "f77dc0eecdebcd774a2a22cb393ad2ff-2");
    }

    #[test]
    fn a_changed_body_is_sent_again_a_set_number_of_times_and_any_other_failure_isnt() {
        let mut n = 0;
        assert!(
            until_whole(|| {
                n += 1;
                if n < 3 { Err(changed().into()) } else { Ok(()) }
            })
            .is_ok()
        );
        assert_eq!(n, 3);
        let mut n = 0;
        assert!(
            until_whole(|| -> Res<()> {
                n += 1;
                Err(changed().into())
            })
            .unwrap_err()
            .is::<KeptChanging>()
        );
        assert_eq!(n, TRIES);
        let mut n = 0;
        assert!(
            until_whole(|| -> Res<()> {
                n += 1;
                Err("no".into())
            })
            .is_err()
        );
        assert_eq!(n, 1);
    }

    /// What the hashes add to a push, per body sent, in CPU and in time:
    ///   cargo test --release -p githost-engine --bin githost-engine hashes_bench -- --ignored --nocapture
    #[test]
    #[ignore = "a benchmark"]
    fn hashes_bench() {
        let cpu = || {
            // SAFETY: clock_gettime writes the timespec it's given, and nothing else.
            let mut t = libc::timespec {
                tv_sec: 0,
                tv_nsec: 0,
            };
            assert_eq!(
                unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut t) },
                0
            );
            std::time::Duration::new(t.tv_sec as u64, t.tv_nsec as u32)
        };
        let body: Vec<u8> = (0..64u32 << 20)
            .map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8)
            .collect();
        let len = body.len() as u64;
        let read = |label: &str, of: &mut dyn Read| {
            let (at, began, mut buf, mut n) =
                (std::time::Instant::now(), cpu(), vec![0; 128 << 10], 0);
            loop {
                let k = of.read(&mut buf).unwrap();
                if k == 0 {
                    break;
                }
                n += k;
            }
            eprintln!(
                "bench {label}: {n} bytes, {:?} of CPU in {:?}",
                cpu() - began,
                at.elapsed()
            );
        };
        for _ in 0..5 {
            read("plain", &mut &body[..]);
            read("hashed", &mut Hashed::new(&body[..], len));
        }
    }
}
