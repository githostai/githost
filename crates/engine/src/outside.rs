//! Other services' keys in what a push would store (docs/contributing/secrets.md): the formats in
//! outside-tokens.json, which lib's `outside-tokens.ts` scans transcripts for too.
//!
//! A match refuses somebody's push, so a format is here only if it can hardly be anything else: a fixed start,
//! an exact shape, and either the service's own checksum (GitHub's and npm's: CRC32 of what comes before it, in
//! base62) or enough different characters that a made-up example isn't one. In the file, `rest` is a regex both
//! languages read alike, its group the secret where the whole isn't; a match ends where no more of a word follows.
//!
//! What's here can't be ended by githost, so unlike its own tokens (leaked.rs) it's never sent anywhere: a push is
//! refused, or let through as its pusher or the repository chose, and answered by hash, never by its text. One
//! already in the same file where the push began isn't new, and doesn't refuse it.

use crate::leaked::{bringing, hash, MAX_TOKENS};
use std::collections::BTreeMap;
use std::sync::LazyLock;

/// A format, as outside-tokens.json has it.
#[derive(serde::Deserialize)]
struct Format {
    /// GitHub's name for it, where GitHub has one.
    #[serde(rename = "type")]
    kind: String,
    starts: String,
    rest: String,
    /// Whether its last 6 characters are the checksum of the 30 before them.
    #[serde(default)]
    crc: bool,
    /// The fewest different characters a real one has.
    #[serde(default)]
    distinct: usize,
    /// The fewest letters of each case a real one has: more than a name in camel case has capitals.
    #[serde(default)]
    mixed: usize,
}

struct Formats {
    /// Every format's start, in the list's order.
    starts: aho_corasick::AhoCorasick,
    list: Vec<(Format, regex::bytes::Regex)>,
}

static FORMATS: LazyLock<Formats> = LazyLock::new(|| {
    let list: Vec<Format> = serde_json::from_str(include_str!("../outside-tokens.json")).expect("outside-tokens.json");
    Formats {
        // Leftmost-first, so it looks many bytes ahead at once: no start runs into another's.
        starts: aho_corasick::AhoCorasick::builder()
            .match_kind(aho_corasick::MatchKind::LeftmostFirst)
            .build(list.iter().map(|f| f.starts.as_bytes()))
            .expect("the starts"),
        list: list
            .into_iter()
            .map(|f| {
                // Bytes, not Unicode: an offset is a byte's, and a file needn't be UTF-8.
                let re = regex::bytes::Regex::new(&format!("(?-u)^(?:{})", f.rest)).expect("a format's rest");
                (f, re)
            })
            .collect(),
    }
});

/// The longest a match is: what's looked at from each start.
const LONGEST: usize = 256;

/// What githost's own stand-ins for a key say of themselves (apps/engine/src/stand-in.ts): no key.
const STAND_IN: &[u8] = b"githostStandIn";

/// GitHub's and npm's checksum: CRC32 of the 30 characters before it, in base62, padded to 6.
fn checked(body: &[u8]) -> bool {
    const DIGITS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    let Some((entropy, sum)) = body.split_at_checked(30) else { return false };
    let mut n = crc32fast::hash(entropy) as usize;
    let mut want = [b'0'; 6];
    for d in want.iter_mut().rev() {
        *d = DIGITS[n % 62];
        n /= 62;
    }
    sum == want
}

/// Each key in `hay`: its format's type and its secret, in order.
pub fn keys(hay: &[u8]) -> impl Iterator<Item = (&'static str, &[u8])> {
    let formats = &*FORMATS;
    formats.starts.find_iter(hay).filter_map(move |m| {
        let (f, re) = &formats.list[m.pattern().as_usize()];
        let rest = &hay[m.end()..hay.len().min(m.start() + LONGEST)];
        let found = re.captures(rest)?;
        let whole = found.get(0)?;
        if rest.get(whole.end()).is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
            return None;
        }
        let secret = found.get(1).unwrap_or(whole).as_bytes();
        let mut seen = [false; 256];
        secret.iter().for_each(|&b| seen[usize::from(b)] = true);
        let real = if f.crc { checked(secret) } else { seen.iter().filter(|&&s| s).count() >= f.distinct }
            && secret.iter().filter(|b| b.is_ascii_uppercase()).count() >= f.mixed
            && secret.iter().filter(|b| b.is_ascii_lowercase()).count() >= f.mixed
            && memchr::memmem::find(secret, STAND_IN).is_none()
            // AWS's own example, in every guide of theirs.
            && !secret.ends_with(b"EXAMPLEKEY");
        real.then_some((f.kind.as_str(), secret))
    })
}

/// A key: its format's type, and the objects it was seen in, each with its line there (1-based).
#[derive(Debug, Clone)]
pub struct Key {
    pub kind: &'static str,
    pub places: BTreeMap<gix::ObjectId, u32>,
}

/// Most objects kept of one key, the lowest ids, so which ones never depends on what was read first: a file
/// that holds one has a version for every commit that touched it.
const MAX_PLACES: usize = 16;

/// Most distinct keys one push is looked through for, those its files had already among them: enough for a
/// scanner's own fixtures.
const MAX_SEEN: usize = 1_000;

/// The keys a push holds, by hash: at most MAX_SEEN, then `more`. Filled from many threads under a lock.
#[derive(Debug, Default, Clone)]
pub struct Seen {
    pub by_hash: BTreeMap<String, Key>,
    pub more: bool,
}

impl Seen {
    /// Look through one object's bytes.
    pub fn look(&mut self, data: &[u8], object: gix::ObjectId) {
        for (kind, key) in keys(data) {
            if self.more {
                return;
            }
            let h = hash(key);
            if self.by_hash.len() == MAX_SEEN && !self.by_hash.contains_key(&h) {
                self.more = true;
                return;
            }
            let places = &mut self.by_hash.entry(h).or_insert_with(|| Key { kind, places: BTreeMap::new() }).places;
            if places.contains_key(&object) {
                continue;
            }
            let at = key.as_ptr() as usize - data.as_ptr() as usize;
            let line = 1 + memchr::memchr_iter(b'\n', &data[..at]).count() as u32;
            places.insert(object, line);
            if places.len() > MAX_PLACES {
                places.pop_last();
            }
        }
    }

    /// Those its pusher took no bypass for. Past the bound it's refused whatever was allowed, since what isn't
    /// named wasn't chosen.
    pub fn refusing(mut self, allow: &[String]) -> Self {
        self.by_hash.retain(|h, _| !allow.contains(h));
        self
    }

    pub fn is_empty(&self) -> bool {
        self.by_hash.is_empty() && !self.more
    }

    /// What was seen, traced to the commit and path that bring each (`db` holds the push's `commits`), less any
    /// already in the file of that path at one of `bases`, the stored commits the push was made on: a fixture's
    /// made-up key was chosen once, and an edit beside it isn't a new leak. One that's also put in another file is
    /// answered there.
    pub fn found<D: gix::objs::Find>(
        &self,
        db: &D,
        commits: &[gix::ObjectId],
        live: &dyn crate::ranged::Live,
        bases: &[gix::ObjectId],
    ) -> Result<KeysFound, Box<dyn std::error::Error + Send + Sync>> {
        let here: std::collections::HashSet<_> = commits.iter().copied().collect();
        let traced: std::collections::HashSet<_> = self.by_hash.values().flat_map(|k| k.places.keys().copied()).filter(|o| !here.contains(o)).collect();
        let brought = if traced.is_empty() { std::collections::HashMap::new() } else { bringing(db, commits, &traced)? };
        let mut before = BTreeMap::new();
        let mut found = Vec::new();
        for (h, key) in &self.by_hash {
            for (object, &line) in &key.places {
                let (commit, path) = match brought.get(object) {
                    Some((c, p)) => (Some(c.to_string()), (!p.is_empty()).then(|| p.clone())),
                    None => (here.contains(object).then(|| object.to_string()), None),
                };
                if let Some(path) = &path
                    && before.entry(path.clone()).or_insert_with(|| held(live, bases, path)).contains(h)
                {
                    continue;
                }
                found.push(Found { kind: key.kind, hash: h.clone(), object: object.to_string(), commit, path, line });
                break;
            }
        }
        let more = self.more || found.len() > MAX_TOKENS;
        found.truncate(MAX_TOKENS);
        Ok(KeysFound { found, more })
    }
}

/// Most stored commits a push is made on that are asked what a file held. A push seldom has more than two.
const MAX_BASES: usize = 8;

/// The keys already in the file at `path` in any of `bases`, by hash. Only for a push that holds one, so what
/// can't be read is no key, and the push is refused as if it were new.
fn held(live: &dyn crate::ranged::Live, bases: &[gix::ObjectId], path: &str) -> std::collections::HashSet<String> {
    let mut held = std::collections::HashSet::new();
    let mut buf = Vec::new();
    for base in bases.iter().take(MAX_BASES) {
        let mut at = match live.find(base, &mut buf) {
            Ok(Some(o)) => match gix::objs::CommitRef::from_bytes(o.data, base.kind()) {
                Ok(c) => c.tree(),
                Err(_) => continue,
            },
            _ => continue,
        };
        let mut there = true;
        for part in path.split('/') {
            let next = match live.find(&at, &mut buf) {
                Ok(Some(o)) => gix::objs::TreeRef::from_bytes(o.data, at.kind())
                    .ok()
                    .and_then(|t| t.entries.iter().find(|e| e.filename == part).map(|e| e.oid.to_owned())),
                _ => None,
            };
            match next {
                Some(id) => at = id,
                None => {
                    there = false;
                    break;
                }
            }
        }
        if there && let Ok(Some(o)) = live.find(&at, &mut buf) {
            held.extend(keys(o.data).map(|(_, key)| hash(key)));
        }
    }
    held
}

/// A push refused because it holds other services' keys: what was found (at most MAX_TOKENS), and whether more.
#[derive(Debug)]
pub struct KeysFound {
    pub found: Vec<Found>,
    pub more: bool,
}

impl std::fmt::Display for KeysFound {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "this push holds other services' keys ({}{} found)", self.found.len(), if self.more { "+" } else { "" })
    }
}

impl std::error::Error for KeysFound {}

/// A key found in a push, answered: its type, its hash, and where. Never its text.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Found {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub hash: String,
    pub object: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub line: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    // Made up as they're tested, so no scanner takes this file for a leak.
    fn body(n: usize, alphabet: &str) -> String {
        let a = alphabet.as_bytes();
        (0..n).map(|i| a[(i * 7 + i / a.len()) % a.len()] as char).collect()
    }
    const WORD: &str = "aB3dE5fG7hJ9kLmNpQrStUvWxYz012468CcDFH";
    const HEX: &str = "0123456789abcdef";

    fn summed(start: &str) -> String {
        let b = body(30, WORD);
        let mut n = crc32fast::hash(b.as_bytes()) as usize;
        let mut sum = Vec::new();
        for _ in 0..6 {
            sum.insert(0, b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"[n % 62] as char);
            n /= 62;
        }
        format!("{start}{b}{}", sum.iter().collect::<String>())
    }

    fn found(hay: &str) -> Vec<&'static str> {
        keys(hay.as_bytes()).map(|(k, _)| k).collect()
    }

    fn every() -> Vec<(&'static str, String)> {
        let long = |s: &str, n: usize| format!("{s}{}", body(n, WORD));
        vec![
            ("github_personal_access_token", summed("ghp_")),
            ("github_fine_grained_personal_access_token", format!("{}_{}", long("github_pat_", 22), body(59, WORD))),
            ("github_oauth_access_token", summed("gho_")),
            ("github_app_user_access_token", summed("ghu_")),
            ("github_app_installation_access_token", summed("ghs_")),
            ("npm_access_token", summed("npm_")),
            ("pypi_api_token", long("pypi-AgEIcHlwaS5vcmc", 150)),
            ("cloudflare_user_api_token", long("cfut_", 48)),
            ("cloudflare_account_api_token", long("cfat_", 48)),
            ("cloudflare_global_user_api_key", long("cfk_", 48)),
            ("aws_secret_access_key", format!("AKIA{}\naws_secret_access_key = {}", "ABCDEFGH234567AB", body(40, WORD))),
            ("anthropic_api_key", long("sk-ant-api03-", 93) + "AA"),
            ("anthropic_admin_api_key", long("sk-ant-admin01-", 93) + "AA"),
            ("anthropic_oauth_token", long("sk-ant-oat01-", 93) + "AA"),
            ("anthropic_oauth_token", long("sk-ant-ort01-", 95)),
            ("openai_api_key", format!("{}T3Blbk{}{}", long("sk-proj-", 74), "FJ", body(74, WORD))),
            ("openai_api_key", format!("{}T3Blbk{}{}", long("sk-svcacct-", 74), "FJ", body(74, WORD))),
            ("openai_admin_api_key", format!("{}T3Blbk{}{}", long("sk-admin-", 58), "FJ", body(58, WORD))),
            ("stripe_api_key", long("sk_live_", 99)),
            ("stripe_live_restricted_key", long("rk_live_", 24)),
            ("slack_api_token", format!("xoxb-{}-{}-{}", "1234567890", "1234567890123", body(24, WORD))),
            ("slack_api_token", format!("xoxp-{0}-{0}-{0}-{1}", "1234567890", body(32, HEX))),
            ("slack_incoming_webhook_url", format!("https://hooks.slack.com/services/T{0}/B{0}/{1}", "01234ABCD", body(24, WORD))),
            ("hf_user_access_token", format!("hf_{}", body(34, "abcdefghijKLMNOPQRSTuvwxyz"))),
            ("digitalocean_personal_access_token", format!("dop_v1_{}", body(64, HEX))),
            ("digitalocean_oauth_token", format!("doo_v1_{}", body(64, HEX))),
            ("gitlab_access_token", long("glpat-", 20)),
            ("sendgrid_api_key", format!("{}.{}", long("SG.", 22), body(43, WORD))),
        ]
    }

    #[test]
    fn finds_every_format() {
        let all = every();
        assert_eq!(all.len(), FORMATS.list.len(), "a key for each format");
        for (kind, key) in &all {
            for hay in [key.clone(), format!("KEY=\"{key}\"\n"), format!("\\n{key}\\n"), format!("x{key},")] {
                assert_eq!(found(&hay), vec![*kind], "{kind}");
            }
        }
    }

    #[test]
    fn leaves_what_is_no_key() {
        // Those of one length: the rest are still themselves a little longer or shorter.
        let vary = ["pypi_api_token", "openai_api_key", "openai_admin_api_key", "stripe_api_key", "stripe_live_restricted_key"];
        // A login's refresh token shares its access token's type, and its length isn't written down anywhere.
        let varies = |kind: &str, key: &str| vary.contains(&kind) || key.starts_with("sk-ant-ort01-");
        for (kind, key) in every().into_iter().filter(|(k, key)| !varies(k, key)) {
            assert_eq!(found(&format!("{key}Zz")), Vec::<&str>::new(), "{kind}: a longer word");
            assert_eq!(found(&key[..key.len() - 12]), Vec::<&str>::new(), "{kind}: cut short");
        }
        let wrong = summed("ghp_").replacen("ghp_a", "ghp_b", 1);
        for hay in [
            wrong,                                                       // its checksum is another's
            format!("ghp_{}", "x".repeat(36)),                           // a placeholder
            format!("sk-ant-api03-{}AA", "x".repeat(93)),
            format!("sk-ant-ort01-{}", "x".repeat(95)),
            format!("sk_live_{}", "x".repeat(24)),
            format!("https://hooks.slack.com/services/T{0}/B{0}/{1}", "00000000", "X".repeat(24)),
            format!("AKIA{}\nwJalrXUtnFEMI/K7MDENG/bPxRfiCY{}", "IOSFODNN7EXAMPLE", "EXAMPLEKEY"),
            format!("AKIA{} {}", "ABCDEFGH234567AB", body(40, HEX)),      // a commit's id beside a key's
            format!("hf_{}", "loadModelFromCheckpointWithRetries"),
            format!("sk-ant-api03-githostStandIn{}AA", body(79, WORD)),  // githost's own stand-in
            "npm_config_registry npm_lifecycle_event glpat- SG. hf_hub_download".into(),
        ] {
            assert_eq!(found(&hay), Vec::<&str>::new(), "{hay}");
        }
        // githost's own token is leaked.rs's, whatever its secret has where GitHub's would end.
        assert!(found(&format!("ghp_{}-{}.1.101", body(36, WORD), body(6, WORD))).is_empty());
    }

    #[test]
    fn answers_a_key_once_on_its_line_and_no_more_than_the_bound() {
        let id = gix::ObjectId::null(gix::hash::Kind::Sha1);
        let key = summed("npm_");
        let mut seen = Seen::default();
        seen.look(format!("a\n{key} {key}\n").as_bytes(), id);
        let (h, at) = seen.by_hash.iter().next().map(|(h, k)| (h.clone(), k.clone())).unwrap();
        assert_eq!((seen.by_hash.len(), at.places[&id]), (1, 2));
        assert!(!seen.clone().refusing(&[]).is_empty());
        assert!(seen.refusing(&[h]).is_empty(), "bypassed");
        // However its objects are read, the same ones are kept.
        let ids: Vec<_> = (0..40u8).map(|i| gix::ObjectId::from_bytes_or_panic(&[i; 20])).collect();
        let kept = |order: &mut dyn Iterator<Item = &gix::ObjectId>| {
            let mut seen = Seen::default();
            order.for_each(|id| seen.look(key.as_bytes(), *id));
            seen.by_hash.into_values().flat_map(|k| k.places.into_keys()).collect::<Vec<_>>()
        };
        assert_eq!(kept(&mut ids.iter()), ids[..MAX_PLACES]);
        assert_eq!(kept(&mut ids.iter().rev()), ids[..MAX_PLACES]);
        let mut many = Seen::default();
        let text: String = (0..=MAX_SEEN).map(|i| format!("sk_live_{}{i:04} ", body(24, WORD))).collect();
        many.look(text.as_bytes(), id);
        assert!(many.more && many.by_hash.len() == MAX_SEEN);
        let all: Vec<String> = many.by_hash.keys().cloned().collect();
        assert!(!many.refusing(&all).is_empty());
    }
}
