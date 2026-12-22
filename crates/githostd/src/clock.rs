//! The clock of what runs in a machine of githost's (githost#864). The machine's is UTC. A person's terminals in
//! their codespace, and the sessions of their agents, keep the time zone the person is in, as `TZ`, so that what's
//! asked for "at 5" and what `date` says are by one clock. githost says the zone: with a session's secrets as it's
//! launched (secrets.rs `OfAgent`), and with a person's call on the machine door (machine_door.rs).
//!
//! A `TZ` that's set on purpose stands: in devcontainer.json, a secret, Claude Code's settings or the machine's
//! image, and so does an image whose own clock isn't UTC.
use std::path::Path;

pub const TZ: &str = "TZ";

/// Whether the clock of a machine whose files are under `root` is UTC, as with no `/etc/localtime` at all.
pub fn is_utc(root: &Path) -> bool {
    match std::fs::read(root.join("etc/localtime")) {
        Ok(local) => {
            std::fs::read(root.join("usr/share/zoneinfo/Etc/UTC")).is_ok_and(|u| u == local)
        }
        Err(_) => true,
    }
}

/// `zone` as `TZ`, where the machine has it and its own clock is UTC. A name it doesn't have would be UTC under
/// another name to some programs, and the zone itself to others.
pub fn tz(root: &Path, zone: &str) -> Option<String> {
    let named = !zone.is_empty()
        && zone.split('/').all(|part| !part.is_empty())
        && zone
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_+-/".contains(&b));
    (named && root.join("usr/share/zoneinfo").join(zone).is_file() && is_utc(root))
        .then(|| zone.to_string())
}

/// Whether Claude Code settings, as their file's text, give what it runs a `TZ`.
pub fn set_in(settings: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(settings).is_ok_and(|v| v["env"][TZ].is_string())
}

/// For an agent in a new conversation on a clock that isn't known to be its person's.
pub const UTC_WORDS: &str = "This machine's clock is UTC, and whoever you work for may be in another time zone. When you tell someone a time, say which zone it's in, and when someone asks for something at a time, find out which zone they mean if it isn't clear.";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_zone_is_kept_only_where_the_machine_has_it_and_no_clock_of_its_own() {
        let root = crate::util::TestDir::new("clock");
        let zones = root.join("usr/share/zoneinfo");
        std::fs::create_dir_all(zones.join("Etc")).unwrap();
        std::fs::create_dir_all(zones.join("Asia")).unwrap();
        std::fs::create_dir_all(root.join("etc")).unwrap();
        std::fs::write(zones.join("Etc/UTC"), "utc").unwrap();
        std::fs::write(zones.join("Asia/Kathmandu"), "ktm").unwrap();
        let ktm = Some("Asia/Kathmandu".to_string());
        assert_eq!(tz(&root, "Asia/Kathmandu"), ktm);
        for not in [
            "",
            "Asia",
            "Asia/Nowhere",
            "../Etc/UTC",
            "/Etc/UTC",
            "Asia//Kathmandu",
        ] {
            assert_eq!(tz(&root, not), None, "{not}");
        }
        std::fs::write(root.join("etc/localtime"), "utc").unwrap();
        assert_eq!(tz(&root, "Asia/Kathmandu"), ktm);
        // The image's own.
        std::fs::write(root.join("etc/localtime"), "ktm").unwrap();
        assert!(!is_utc(&root));
        assert_eq!(tz(&root, "Etc/UTC"), None);
    }

    #[test]
    fn a_tz_in_settings_is_one_set_on_purpose() {
        assert!(set_in(br#"{"env":{"TZ":"Europe/Kyiv"}}"#));
        assert!(!set_in(br#"{"env":{"LANG":"C"}}"#));
        assert!(!set_in(b"{}"));
        assert!(!set_in(b""));
    }
}
