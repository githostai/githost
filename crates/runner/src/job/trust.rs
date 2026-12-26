//! A saved key in a container of the job's: `container:`, or an action that runs in Docker.
//!
//! Where a job uses a saved key, githost answers for the key's host with a certificate of its own. This machine
//! trusts it from its start (crates/githostd/trust-intercept.sh), and variables point programs at the files it's in
//! (apps/engine/src/agent-keys.ts TRUST_ENV). A container has files of its own, so it's given the certificate before
//! it starts, and each variable then names the file that's there (githost/githost#598).
//!
//! - The certificate is added to the image's own list, wherever that is, so what the image trusts for itself stays.
//!   An image with no list gets this machine's.
//! - It goes where the image's own tool looks for more too, so that a step which makes the list again keeps it.
//! - It's copied in and never mounted: a package can't replace a mounted file, so installing `ca-certificates` in a
//!   step would fail.

use super::{Runner, passed_env};
use std::collections::HashMap;

/// Where images keep their list, each with the folder their tool adds certificates from. The first there is the
/// one: Fedora's family links Debian's name to its own list.
const LISTS: [(&str, &str); 5] = [
    (
        "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
        "/etc/pki/ca-trust/source/anchors",
    ),
    (
        "/var/lib/ca-certificates/ca-bundle.pem",
        "/etc/pki/trust/anchors",
    ),
    (DEBIAN, DEBIAN_MORE),
    ("/etc/ssl/certs/ca-bundle.crt", DEBIAN_MORE),
    ("/etc/ssl/cert.pem", DEBIAN_MORE),
];
/// Debian's, Ubuntu's and Alpine's.
const DEBIAN: &str = "/etc/ssl/certs/ca-certificates.crt";
const DEBIAN_MORE: &str = "/usr/local/share/ca-certificates";

/// The variable that names the certificate by itself. The others name a list.
const ALONE: &str = "NODE_EXTRA_CA_CERTS";
const LIST: &str = "SSL_CERT_FILE";

/// What a container is told in place of this machine's variables: by each one's name and value, the value that's true
/// there, or none where there's nothing to name. Empty for a job with no saved key.
#[derive(Debug, Default, PartialEq)]
pub(super) struct Trust(HashMap<(String, String), Option<String>>);

/// A file for a container. `new` where the image has none of that name.
pub(super) struct File {
    path: String,
    bytes: Vec<u8>,
    new: bool,
}
type Files = Vec<File>;

impl Trust {
    /// The same where `files` couldn't be put there: no variable names one that would have been new.
    fn without(mut self, files: &[File]) -> Trust {
        for there in self.0.values_mut() {
            if files
                .iter()
                .any(|f| f.new && Some(&f.path) == there.as_ref())
            {
                *there = None;
            }
        }
        self
    }

    /// `-e` for a variable that's another in the container. None for one that's passed as it is.
    pub(super) fn told(&self, var: &(String, String)) -> Option<Vec<String>> {
        self.0.get(var).map(|v| match v {
            Some(v) => vec!["-e".into(), format!("{}={v}", var.0)],
            None => Vec::new(),
        })
    }
}

/// The variables this machine has for its saved keys, and the two files they name.
struct Ours {
    vars: Vec<(String, String)>,
    alone: String,
    list: String,
}

impl Ours {
    fn of(vars: Vec<(String, String)>) -> Option<Ours> {
        let get = |k: &str| vars.iter().find(|v| v.0 == k).map(|v| v.1.clone());
        Some(Ours {
            alone: get(ALONE)?,
            list: get(LIST)?,
            vars,
        })
    }

    /// What a container is told whose list is at `list`. The certificate by itself is where it is here.
    fn told(&self, list: &str) -> Trust {
        Trust(
            self.vars
                .iter()
                .filter_map(|v| match &v.1 {
                    p if *p == self.list => Some((v.clone(), Some(list.to_string()))),
                    p if *p == self.alone => Some((v.clone(), Some(p.clone()))),
                    _ => None,
                })
                .collect(),
        )
    }

    /// The files the image itself names in the variables of ours that name `ours`: they'd no longer be read.
    fn named_by<'a>(&self, image_env: &'a str, ours: &str) -> Vec<&'a str> {
        let mut files: Vec<&str> = image_env
            .lines()
            .filter_map(|l| l.split_once('='))
            .filter(|(k, v)| {
                v.starts_with('/') && self.vars.iter().any(|(n, p)| n == k && p == ours)
            })
            .map(|(_, v)| v)
            .collect();
        files.sort_unstable();
        files.dedup();
        files
    }
}

fn has(list: &[u8], cert: &[u8]) -> bool {
    let cert = cert.trim_ascii();
    list.windows(cert.len().max(1)).any(|w| w == cert)
}

/// Each of `parts` that isn't in those before it, one after another.
fn together(parts: &[Vec<u8>]) -> Vec<u8> {
    let mut all: Vec<u8> = Vec::new();
    for p in parts.iter().filter(|p| !p.trim_ascii().is_empty()) {
        if all.is_empty() {
            all.clone_from(p);
        } else if !has(&all, p) {
            all.push(b'\n');
            all.extend(p);
        }
    }
    all
}

/// A tar archive of `files`, each by its whole path, root's and for anybody to read. It names no folder, so Docker
/// follows those that are there, links too, and makes only the others.
fn tar(files: &[File]) -> Vec<u8> {
    let mut out = Vec::new();
    for File { path, bytes, .. } in files {
        let mut h = [0u8; 512];
        let mut put = |at: usize, s: &[u8]| h[at..at + s.len()].copy_from_slice(s);
        // Each path is at most 100 bytes: they're those above, and this machine's own two.
        put(0, path.trim_start_matches('/').as_bytes());
        put(100, b"0000644\0");
        put(108, b"0000000\0");
        put(116, b"0000000\0");
        put(124, format!("{:011o}\0", bytes.len()).as_bytes());
        put(136, b"00000000000\0");
        put(148, b"        ");
        put(156, b"0");
        put(257, b"ustar\x0000");
        let sum: u32 = h.iter().map(|b| u32::from(*b)).sum();
        h[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
        out.extend(h);
        out.extend(bytes);
        out.resize(out.len().next_multiple_of(512), 0);
    }
    out.resize(out.len() + 1024, 0);
    out
}

impl Runner<'_> {
    /// Whether the job uses a saved key, so that its containers need the certificate.
    pub(super) fn uses_saved_keys(&self) -> bool {
        self.ours().is_some()
    }

    fn ours(&self) -> Option<Ours> {
        Ours::of(passed_env(
            std::env::var("GITHOST_PASS_ENV").ok().as_deref(),
            |k| std::env::var(k).ok(),
        ))
        .filter(|o| std::fs::read(&o.alone).is_ok_and(|b| !b.trim_ascii().is_empty()))
    }

    /// Give the job's own container, made and not started, the certificate of githost's key door: what its variables
    /// name there. `image_env` is what it has set itself, a line each. Where it can't be given, the job goes on: calls
    /// to other hosts work, and the log says what doesn't.
    pub(super) fn trust(&mut self, container: &str, image_env: &str) -> Trust {
        let (trust, files) = self.trust_for(container, image_env);
        match self.put(container, &files) {
            Ok(()) => trust,
            Err(e) => {
                self.untrusted(&e);
                trust.without(&files)
            }
        }
    }

    pub(super) fn untrusted(&mut self, why: &str) {
        self.line(&format!(
            "##[warning]githost couldn't add its certificate to this container, so calls from it that use a saved key will fail: {why}"
        ));
    }

    /// What a container like `container` needs: what its variables name, and the files to put in it before it starts.
    /// Nothing for a job with no saved key.
    pub(super) fn trust_for(&self, container: &str, image_env: &str) -> (Trust, Files) {
        let Some(ours) = self.ours() else {
            return Default::default();
        };
        let read = |p: &str| std::fs::read(p).unwrap_or_default();
        let cert = read(&ours.alone);
        let found = LISTS
            .iter()
            .find_map(|(p, more)| Some((*p, *more, self.read_in(container, p)?)));
        let made = found.is_none();
        let (at, more, list) = found.unwrap_or_else(|| (DEBIAN, DEBIAN_MORE, read(&ours.list)));
        let with = |first: Vec<u8>, name: &str| {
            let mut parts = vec![first];
            parts.extend(
                ours.named_by(image_env, name)
                    .iter()
                    .filter_map(|p| self.read_in(container, p)),
            );
            parts.push(cert.clone());
            together(&parts)
        };
        let file = |path: String, bytes, new| File { path, bytes, new };
        let all = with(list.clone(), &ours.list);
        let mut files = vec![
            file(ours.alone.clone(), with(cert.clone(), &ours.alone), true),
            file(format!("{more}/githost-intercept.crt"), cert.clone(), true),
        ];
        // One that has it already may be this machine's own, which a workflow mounted.
        if made || all != list {
            files.push(file(at.into(), all, made));
        }
        (ours.told(at), files)
    }

    pub(super) fn put(&self, container: &str, files: &[File]) -> Result<(), String> {
        if files.is_empty() {
            return Ok(());
        }
        let archive = self.root.join("files/trust.tar");
        std::fs::write(&archive, tar(files)).map_err(|e| e.to_string())?;
        let done = self.quietly(
            &[
                "sh",
                "-c",
                "exec docker cp - \"$1:/\" < \"$0\"",
                &archive.to_string_lossy(),
                container,
            ]
            .map(String::from),
            &self.docker_env(),
        );
        std::fs::remove_file(&archive).ok();
        done.map(|_| ())
    }

    /// A file in a container, wherever a link there leads. None when there's none, or nothing in it.
    fn read_in(&self, container: &str, path: &str) -> Option<Vec<u8>> {
        let to = self.root.join("files/trust.pem");
        std::fs::remove_file(&to).ok();
        let got = self
            .docker(&[
                "cp",
                "-L",
                &format!("{container}:{path}"),
                &to.to_string_lossy(),
            ])
            .ok()
            .and_then(|_| std::fs::read(&to).ok())
            .filter(|b| !b.trim_ascii().is_empty());
        // A folder of that name comes as one.
        if std::fs::remove_file(&to).is_err() {
            std::fs::remove_dir_all(&to).ok();
        }
        got
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ours() -> Ours {
        Ours::of(
            [
                ("NODE_EXTRA_CA_CERTS", "/cf/ca.crt"),
                ("SSL_CERT_FILE", "/all.crt"),
                ("PIP_CERT", "/all.crt"),
                ("DENO_TLS_CA_STORE", "system,mozilla"),
            ]
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .to_vec(),
        )
        .unwrap()
    }

    #[test]
    fn variables_name_what_is_in_the_container() {
        let var = |k: &str, v: &str| (k.to_string(), v.to_string());
        let t = ours().told("/rhel.pem");
        assert_eq!(
            t.told(&var("PIP_CERT", "/all.crt")).unwrap(),
            ["-e", "PIP_CERT=/rhel.pem"]
        );
        assert_eq!(
            t.told(&var("NODE_EXTRA_CA_CERTS", "/cf/ca.crt")).unwrap(),
            ["-e", "NODE_EXTRA_CA_CERTS=/cf/ca.crt"]
        );
        // A workflow's own, and what names no file, go as they are.
        assert_eq!(t.told(&var("PIP_CERT", "/mine.crt")), None);
        assert_eq!(t.told(&var("DENO_TLS_CA_STORE", "system,mozilla")), None);
        // Files that couldn't be put there: nothing names one that isn't, and the image's own list still counts.
        let file = |path: &str, new| File {
            path: path.into(),
            bytes: vec![],
            new,
        };
        let t = t.without(&[file("/rhel.pem", false), file("/cf/ca.crt", true)]);
        assert_eq!(
            t.told(&var("SSL_CERT_FILE", "/all.crt")).unwrap(),
            ["-e", "SSL_CERT_FILE=/rhel.pem"]
        );
        assert_eq!(
            t.told(&var("NODE_EXTRA_CA_CERTS", "/cf/ca.crt")),
            Some(vec![])
        );
        assert_eq!(
            Trust::default().told(&var("SSL_CERT_FILE", "/all.crt")),
            None
        );
    }

    #[test]
    fn only_a_job_with_a_saved_key_has_any() {
        assert!(Ours::of(vec![]).is_none());
        assert!(Ours::of(vec![("SSL_CERT_FILE".into(), "/all.crt".into())]).is_none());
    }

    #[test]
    fn what_the_image_names_itself_is_read_too() {
        let env = "PATH=/bin\nSSL_CERT_FILE=/acme.pem\nPIP_CERT=/acme.pem\nNODE_EXTRA_CA_CERTS=/node.pem\nDENO_TLS_CA_STORE=system\n";
        assert_eq!(ours().named_by(env, "/all.crt"), ["/acme.pem"]);
        assert_eq!(ours().named_by(env, "/cf/ca.crt"), ["/node.pem"]);
    }

    #[test]
    fn a_list_keeps_what_it_had_and_has_each_certificate_once() {
        let b = |s: &str| s.as_bytes().to_vec();
        assert_eq!(
            together(&[b("one\ntwo\n"), b("two\n"), b(""), b("three\n")]),
            b("one\ntwo\n\nthree\n")
        );
    }

    #[test]
    fn an_archive_tar_reads() {
        let dir = std::env::temp_dir().join(format!("githost-trust-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let long = "x".repeat(700);
        let file = |path: &str, bytes: &str| File {
            path: path.into(),
            bytes: bytes.into(),
            new: true,
        };
        std::fs::write(
            dir.join("a.tar"),
            tar(&[file("/etc/a/one.crt", "one"), file("/two.crt", &long)]),
        )
        .unwrap();
        let ok = crate::start::command("tar")
            .args(["-xf", "a.tar"])
            .current_dir(&dir)
            .status()
            .unwrap();
        assert!(ok.success());
        let read = |p: &str| std::fs::read_to_string(dir.join(p)).unwrap();
        assert_eq!(
            (read("etc/a/one.crt"), read("two.crt")),
            ("one".into(), long)
        );
        std::fs::remove_dir_all(&dir).ok();
    }
}
