//! The pictures an agent looked at, as its conversation names them (githost#764): a tool's answer holds one
//! whole, as base64, and what's sent of the line says which it is, by the SHA-256 of its bytes. The bytes go
//! to githost on their own, before the line.
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// The most one may be, as githost takes it (auth's `MAX_PIECE`). A larger one stays here.
const MOST: usize = 4 << 20;

#[derive(Debug, PartialEq, Eq)]
pub struct Picture {
    pub sha256: String,
    pub bytes: Vec<u8>,
}

/// The picture in `b`, an `image` part of a tool's answer. None where it isn't there whole, is none of the
/// kinds githost shows or is too large.
pub fn of(b: &Value) -> Option<Picture> {
    let data = b["source"]["data"].as_str()?;
    if data.len() / 4 * 3 > MOST + 2 {
        return None;
    }
    let bytes = STANDARD.decode(data).ok()?;
    if bytes.len() > MOST || kind(&bytes).is_none() {
        return None;
    }
    Some(Picture {
        sha256: crate::util::hex(&Sha256::digest(&bytes)),
        bytes,
    })
}

/// What the line says of an `image` part: which picture it is, or only that there was one.
pub fn named(b: &Value) -> Value {
    let mut out = Map::from_iter([("type".to_string(), json!("image"))]);
    if let Some(p) = of(b) {
        out.insert("picture".into(), p.sha256.clone().into());
        out.insert("media_type".into(), kind(&p.bytes).into());
        out.insert("bytes".into(), p.bytes.len().into());
        if let Some((width, height)) = size(&p.bytes) {
            out.insert("width".into(), width.into());
            out.insert("height".into(), height.into());
        }
    }
    Value::Object(out)
}

/// What the first bytes say it is (packages/lib/src/image-type.ts says the same).
fn kind(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

/// How wide and how high it is, where its first parts say, and neither is nothing.
fn size(b: &[u8]) -> Option<(u32, u32)> {
    let size = match kind(b)? {
        "image/png" => (b.get(12..16)? == b"IHDR").then_some((be(b, 16, 4)?, be(b, 20, 4)?)),
        "image/gif" => Some((le(b, 6, 2)?, le(b, 8, 2)?)),
        "image/webp" => webp(b),
        _ => jpeg(b),
    };
    size.filter(|&(w, h)| w > 0 && h > 0)
}

fn webp(b: &[u8]) -> Option<(u32, u32)> {
    match b.get(12..16)? {
        b"VP8 " => Some((le(b, 26, 2)? & 0x3fff, le(b, 28, 2)? & 0x3fff)),
        b"VP8L" => {
            let bits = le(b, 21, 4)?;
            Some(((bits & 0x3fff) + 1, (bits >> 14 & 0x3fff) + 1))
        }
        b"VP8X" => Some((le(b, 24, 3)? + 1, le(b, 27, 3)? + 1)),
        _ => None,
    }
}

/// A JPEG's is in its frame header, after segments that each say how long they are.
fn jpeg(b: &[u8]) -> Option<(u32, u32)> {
    let mut at = 2;
    loop {
        if *b.get(at)? != 0xff {
            return None;
        }
        match *b.get(at + 1)? {
            0xff => at += 1,
            // The frame headers: all of C0 to CF but the tables and the arithmetic coding's.
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf => {
                return Some((be(b, at + 7, 2)?, be(b, at + 5, 2)?));
            }
            0xd8..=0xda => return None,
            _ => at += 2 + be(b, at + 2, 2)?.max(2) as usize,
        }
    }
}

fn be(b: &[u8], at: usize, n: usize) -> Option<u32> {
    let bytes = b.get(at..at + n)?;
    Some(bytes.iter().fold(0, |v, &x| v << 8 | u32::from(x)))
}

fn le(b: &[u8], at: usize, n: usize) -> Option<u32> {
    let bytes = b.get(at..at + n)?;
    Some(bytes.iter().rev().fold(0, |v, &x| v << 8 | u32::from(x)))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A PNG as far as its header goes, `w` by `h`.
    pub fn png(w: u32, h: u32) -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        b.extend(w.to_be_bytes());
        b.extend(h.to_be_bytes());
        b
    }

    pub fn part(bytes: &[u8]) -> Value {
        json!({ "type": "image", "source": { "type": "base64", "data": STANDARD.encode(bytes) } })
    }

    #[test]
    fn its_kind_and_size_are_read_from_its_bytes() {
        let riff = |rest: &[u8]| [b"RIFF\0\0\0\0WEBP".as_slice(), rest].concat();
        let jpeg = b"\xff\xd8\xff\xe0\0\x04ab\xff\xff\xc2\0\x11\x08\x02\x58\x03\x20\x03";
        for (bytes, kind, size) in [
            (png(1280, 720), "image/png", Some((1280, 720))),
            (
                b"GIF89a\x20\x03\x58\x02".to_vec(),
                "image/gif",
                Some((800, 600)),
            ),
            (jpeg.to_vec(), "image/jpeg", Some((800, 600))),
            (
                riff(b"VP8 \0\0\0\0\0\0\0\x9d\x01\x2a\x20\x03\x58\x02"),
                "image/webp",
                Some((800, 600)),
            ),
            (
                riff(b"VP8L\0\0\0\0\x2f\x1f\xc3\x95\0"),
                "image/webp",
                Some((800, 600)),
            ),
            (
                riff(b"VP8X\0\0\0\0\0\0\0\0\x1f\x03\0\x57\x02\0"),
                "image/webp",
                Some((800, 600)),
            ),
            // Cut short, or with nothing in it: the page has a box of its own for these.
            (b"\xff\xd8\xff\xe0\0\x04".to_vec(), "image/jpeg", None),
            (png(0, 720), "image/png", None),
        ] {
            let said = named(&part(&bytes));
            assert_eq!(said["media_type"], kind);
            assert_eq!(said["bytes"], bytes.len());
            assert_eq!(super::size(&bytes), size, "{kind}");
            assert_eq!(said.get("width").is_some(), size.is_some());
        }
    }

    #[test]
    fn what_githost_cant_show_is_only_said_to_have_been_there() {
        let mut large = png(1, 1);
        large.resize(MOST + 1, 0);
        for b in [
            part(b"<svg/>"),
            part(&large),
            json!({ "type": "image", "source": { "type": "url", "url": "https://x.example/a.png" } }),
            json!({ "type": "image", "source": { "type": "base64", "data": "not base64" } }),
        ] {
            assert_eq!(named(&b), json!({ "type": "image" }));
        }
        large.truncate(MOST);
        assert_eq!(of(&part(&large)).unwrap().bytes.len(), MOST);
    }
}
