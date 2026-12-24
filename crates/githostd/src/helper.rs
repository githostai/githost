//! Credentials reach a session only through the runner, never through its environment.
//!
//! The session's settings name a nonce (`GITHOST_SESSION`) and two helpers: git's credential helper
//! (`githostd credential`) and the MCP server's `headersHelper` (`githostd token`). Both ask the
//! runner over a Unix socket only this user can open, presenting the nonce, and get the agent's
//! current session token. githost mints it for about an hour; the runner renews it. A nonce works
//! only on this machine, only while its session is the runner's, and is never a credential githost
//! accepts.

use std::io::{BufRead, BufReader, Read, Write};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
use std::time::Duration;

/// Where helpers reach the runner: a Unix socket path (the default: only this user can open it,
/// and the peer's uid is checked), or `tcp:127.0.0.1:<port>` where Unix sockets can't be bound
/// (some sandboxes refuse them). Over TCP the nonce alone identifies the session, so it's never on a
/// command line, which any account on the computer can read.
pub fn is_tcp(addr: &str) -> bool {
    addr.starts_with("tcp:")
}

type Lookup = dyn Fn(&str, Asker) -> Result<(String, String), String> + Send + Sync;

/// Which helper asks. Only the MCP server's shows that a session came up with what it was launched with:
/// git's is asked by githostd's own clones too.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Asker {
    Git,
    Mcp,
}

type Closing = std::sync::Arc<std::sync::atomic::AtomicBool>;

/// The loopback ports `serve` listens on, each with whether it's being given up (`close`).
static SERVED: std::sync::Mutex<Vec<(std::net::SocketAddr, Closing)>> =
    std::sync::Mutex::new(Vec::new());

/// Stop answering on loopback ports and let them go, before this process hands over to another
/// version that binds the same one (`main::switch` on Windows, where this process stays, waiting
/// for it; elsewhere it's replaced, and its sockets go with it). Sessions keep asking at that port,
/// and the new version answers there.
pub fn close() {
    close_where(|_| true);
}

fn close_where(which: impl Fn(&std::net::SocketAddr) -> bool) {
    let closing: Vec<_> = {
        let mut served = SERVED
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (go, stay) = std::mem::take(&mut *served)
            .into_iter()
            .partition(|(a, _)| which(a));
        *served = stay;
        go
    };
    for (a, flag) in closing {
        flag.store(true, std::sync::atomic::Ordering::SeqCst);
        // Wakes the listener's accept, which then sees its flag and drops the listener.
        let _ = std::net::TcpStream::connect_timeout(&a, Duration::from_secs(1));
    }
}

/// Answer helpers at `addr` until the process ends or `close`; returns the address bound (a TCP port of 0
/// becomes the one chosen). `lookup(nonce, asker)` gives `(login, token)`, or why there's none, in words the
/// helper prints.
pub fn serve(
    addr: &str,
    lookup: impl Fn(&str, Asker) -> Result<(String, String), String> + Send + Sync + 'static,
) -> std::io::Result<String> {
    let lookup: std::sync::Arc<Lookup> = std::sync::Arc::new(lookup);
    if let Some(a) = addr.strip_prefix("tcp:") {
        let l = listen(a)?;
        let local = l.local_addr()?;
        let bound = format!("tcp:{local}");
        let closing = Closing::default();
        SERVED
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push((local, closing.clone()));
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                if closing.load(std::sync::atomic::Ordering::SeqCst) {
                    // The listener goes with this thread, and its port with it.
                    break;
                }
                let lookup = lookup.clone();
                std::thread::spawn(move || {
                    let _ = answer(&s, &s, &*lookup);
                });
            }
        });
        return Ok(bound);
    }
    serve_unix(addr, lookup)
}

/// Listen at `at`. A port of ours from before a restart can be taken for a moment, by any program's connection
/// that was given it meanwhile, and the sessions at work know no other: so it's waited for, within what they
/// wait for us (`alive`).
fn listen(at: &str) -> std::io::Result<std::net::TcpListener> {
    let until = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        match std::net::TcpListener::bind(at) {
            Err(e)
                if e.kind() == std::io::ErrorKind::AddrInUse
                    && std::time::Instant::now() < until =>
            {
                std::thread::sleep(Duration::from_millis(100));
            }
            bound => return bound,
        }
    }
}

#[cfg(windows)]
fn serve_unix(addr: &str, _: std::sync::Arc<Lookup>) -> std::io::Result<String> {
    Err(std::io::Error::other(format!(
        "{addr}: on Windows the helpers' address is a loopback port (`tcp:127.0.0.1:<port>`)"
    )))
}

/// `d`, made for this user alone, or found so. Anybody can make a folder in `/tmp`, and whoever owned this one could
/// put a socket of their own in it, for sessions to ask and to tell their nonce.
#[cfg(unix)]
fn private_dir(d: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    match std::fs::DirBuilder::new().mode(0o700).create(d) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    // The folder itself, never what a link there leads to.
    let m = std::fs::symlink_metadata(d)?;
    if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
        return Err(std::io::Error::other(format!(
            "{} isn't a folder that only you can open",
            d.display()
        )));
    }
    Ok(())
}

#[cfg(unix)]
fn serve_unix(addr: &str, lookup: std::sync::Arc<Lookup>) -> std::io::Result<String> {
    let socket = std::path::Path::new(addr);
    let most = crate::config::SOCKET_PATH_MOST;
    if socket.as_os_str().len() > most {
        return Err(std::io::Error::other(format!(
            "a socket's path can be {most} bytes long, and this one is {}",
            socket.as_os_str().len()
        )));
    }
    if let Some(d) = socket.parent() {
        if d.parent() == Some(std::path::Path::new("/tmp")) {
            private_dir(d)?;
        } else {
            std::fs::create_dir_all(d)?;
        }
    }
    let _ = std::fs::remove_file(socket);
    let l = UnixListener::bind(socket)?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600))?;
    std::thread::spawn(move || {
        for s in l.incoming().flatten() {
            let lookup = lookup.clone();
            std::thread::spawn(move || {
                if same_user(&s) {
                    let _ = answer(&s, &s, &*lookup);
                }
            });
        }
    });
    Ok(addr.to_string())
}

/// Whether the process at the other end is this user's: whoever asks, for the runner, and whoever listens, for a
/// helper.
#[cfg(unix)]
fn same_user(s: &UnixStream) -> bool {
    peer(s) == Some(unsafe { libc::geteuid() })
}

#[cfg(unix)]
fn peer(s: &UnixStream) -> Option<libc::uid_t> {
    let fd = std::os::fd::AsRawFd::as_raw_fd(s);
    #[cfg(target_os = "macos")]
    {
        let (mut uid, mut gid): (libc::uid_t, libc::gid_t) = (0, 0);
        (unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } == 0).then_some(uid)
    }
    #[cfg(target_os = "linux")]
    {
        let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let r = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                &mut cred as *mut _ as *mut libc::c_void,
                &mut len,
            )
        };
        (r == 0).then_some(cred.uid)
    }
}

/// What the helpers hear for a nonce that's no session's here.
pub const NOT_HERE: &str = "this session isn't running on this runner";

fn answer(r: impl std::io::Read, mut w: impl Write, lookup: &Lookup) -> std::io::Result<()> {
    let mut line = String::new();
    BufReader::new(r.take(4096)).read_line(&mut line)?;
    let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap_or_default();
    let asker = if v["mcp"] == true {
        Asker::Mcp
    } else {
        Asker::Git
    };
    let found = match v["nonce"].as_str() {
        Some(n) => lookup(n, asker),
        None => Err(NOT_HERE.to_string()),
    };
    let reply = match found {
        Ok((login, token)) => serde_json::json!({ "login": login, "token": token }),
        Err(why) => serde_json::json!({ "error": why }),
    };
    writeln!(w, "{reply}")
}

/// What the runner has left at `file` for the session's agent, once, as Claude Code takes it from the hook before a
/// tool (`alive`): the agent reads it with what that tool answers. `asked` is what Claude Code says of the tool. A
/// subagent's is passed over, as what it hears ends with it. So is a plugin's own call, which no agent reads the answer
/// of: githost's asks for deliveries every 25 seconds, so it took nearly all there was (githost#985).
pub fn left_word(file: &std::path::Path, asked: impl Read) -> Option<serde_json::Value> {
    // Nearly always, and before anything else: it's looked for at every tool.
    if !file.exists() {
        return None;
    }
    let asked: serde_json::Value = serde_json::from_reader(asked).ok()?;
    let plugins = asked["tool_use_id"]
        .as_str()
        .is_some_and(|id| id.starts_with("toolu_plugin_"));
    if asked["agent_id"].is_string() || plugins {
        return None;
    }
    // Two tools can begin at once: only one of them takes it.
    let mine = file.with_extension(std::process::id().to_string());
    std::fs::rename(file, &mine).ok()?;
    let words = std::fs::read_to_string(&mine);
    let _ = std::fs::remove_file(&mine);
    Some(serde_json::json!({ "hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "additionalContext": words.ok()?.trim(),
    } }))
}

/// The runner at `addr`, and nobody else. Its socket can be in `/tmp` (`config::short_socket`), and once that's gone,
/// another user could have one there of their own, to hand a session a sign-in of theirs.
#[cfg(unix)]
fn reach(addr: &str, ours: impl Fn(&UnixStream) -> bool) -> Result<UnixStream, String> {
    let s = UnixStream::connect(addr)
        .map_err(|e| format!("githost-runner isn't answering at {addr}: {e}"))?;
    if ours(&s) {
        Ok(s)
    } else {
        Err(format!(
            "another user's program answers at {addr}, not githost-runner"
        ))
    }
}

/// Whether the runner answers at `addr`, trying for `within`: long enough to ride out its restart
/// into a new version, which leaves the address unanswered for a moment.
pub fn answers(addr: &str, within: Duration) -> bool {
    let until = std::time::Instant::now() + within;
    loop {
        let up = match addr.strip_prefix("tcp:") {
            Some(a) => std::net::TcpStream::connect(a).is_ok(),
            #[cfg(unix)]
            None => reach(addr, same_user).is_ok(),
            #[cfg(windows)]
            None => false,
        };
        if up || std::time::Instant::now() >= until {
            return up;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Ask the runner for the session's current credential.
pub fn ask(addr: &str, nonce: &str, asker: Asker) -> Result<(String, String), String> {
    let req = format!(
        "{}\n",
        serde_json::json!({ "nonce": nonce, "mcp": asker == Asker::Mcp })
    );
    let mut line = String::new();
    let t = Some(Duration::from_secs(8));
    if let Some(a) = addr.strip_prefix("tcp:") {
        let s = connect_tcp(a)?;
        s.set_read_timeout(t).ok();
        (&s).write_all(req.as_bytes()).map_err(|e| e.to_string())?;
        BufReader::new(&s)
            .read_line(&mut line)
            .map_err(|e| e.to_string())?;
    } else {
        #[cfg(windows)]
        return Err(format!(
            "githost-runner's address isn't a loopback port: {addr}"
        ));
        #[cfg(unix)]
        {
            let s = reach(addr, same_user)?;
            s.set_read_timeout(t).ok();
            (&s).write_all(req.as_bytes()).map_err(|e| e.to_string())?;
            BufReader::new(&s)
                .read_line(&mut line)
                .map_err(|e| e.to_string())?;
        }
    }
    let v: serde_json::Value = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
    match (v["login"].as_str(), v["token"].as_str()) {
        (Some(l), Some(t)) => Ok((l.to_string(), t.to_string())),
        _ => Err(v["error"].as_str().unwrap_or("no answer").to_string()),
    }
}

/// The runner's helpers on loopback TCP: directly, or, from inside a sandbox whose only way out is
/// its network proxy (Claude Code's on Linux, where the sandbox has a network of its own), through
/// that proxy with CONNECT. The proxy runs outside, so it reaches the runner's loopback, and lets
/// through only the hosts the session's settings allow.
fn connect_tcp(a: &str) -> Result<std::net::TcpStream, String> {
    let direct = std::net::TcpStream::connect(a);
    let e = match direct {
        Ok(s) => return Ok(s),
        Err(e) => e,
    };
    let proxy = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()));
    let Some(proxy) = proxy else {
        return Err(format!("githost-runner isn't answering at {a}: {e}"));
    };
    through_proxy(&proxy, a).map_err(|p| {
        format!("githost-runner isn't answering at {a}: {e}; nor through the sandbox's proxy: {p}")
    })
}

/// A tunnel to `a` through the HTTP proxy at `proxy` (`http://[user:pass@]host:port`).
fn through_proxy(proxy: &str, a: &str) -> Result<std::net::TcpStream, String> {
    let rest = proxy
        .strip_prefix("http://")
        .ok_or("not an http:// proxy")?
        .trim_end_matches('/');
    let (auth, at) = match rest.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, rest),
    };
    let s = std::net::TcpStream::connect(at).map_err(|e| e.to_string())?;
    s.set_read_timeout(Some(Duration::from_secs(8))).ok();
    let mut req = format!("CONNECT {a} HTTP/1.1\r\nHost: {a}\r\n");
    if let Some(u) = auth {
        req.push_str(&format!(
            "Proxy-Authorization: Basic {}\r\n",
            base64(&percent_decode(u))
        ));
    }
    req.push_str("\r\n");
    (&s).write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    // The answer's head, byte by byte, so nothing after it is read from the tunnel.
    let mut head = Vec::new();
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 {
            return Err("the proxy's answer is too long".into());
        }
        match std::io::Read::read(&mut &s, &mut b) {
            Ok(1) => head.push(b[0]),
            Ok(_) => return Err("the proxy closed the connection".into()),
            Err(e) => return Err(e.to_string()),
        }
    }
    let status = String::from_utf8_lossy(&head);
    let first = status.lines().next().unwrap_or("");
    if first.split_whitespace().nth(1) != Some("200") {
        return Err(first.to_string());
    }
    Ok(s)
}

/// Standard base64, with padding.
fn base64(b: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        for (i, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            if i <= c.len() {
                out.push(A[(n >> shift & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// `%XX` in a URL's user part, as the proxy's credentials are written there.
fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16)
        {
            out.push(v);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    out
}

/// `githostd credential <get|store|erase>`: git's credential helper protocol on stdin/stdout.
pub fn credential(op: &str, socket: &str, nonce: &str) -> i32 {
    // Read git's request through to the blank line (it must be consumed even when not answered).
    let mut req = String::new();
    for l in std::io::stdin().lock().lines().map_while(Result::ok) {
        if l.is_empty() {
            break;
        }
        req.push_str(&l);
        req.push('\n');
    }
    if op != "get" {
        return 0;
    }
    match ask(socket, nonce, Asker::Git) {
        Ok((login, token)) => {
            print!("username={login}\npassword={token}\n");
            0
        }
        Err(e) => {
            eprintln!("githost-runner credential: {e}");
            1
        }
    }
}

/// `githostd token`: Claude Code's MCP `headersHelper` (prints a JSON object of headers).
///
/// It always gives an `Authorization` header, one githost refuses when the runner can't give the
/// session's token (the runner stopped or leaving, the session no longer its). Without one, Claude Code
/// asks the server again with no credential, and a refusal of that sends it looking for a sign-in:
/// it records what it found about githost's server in the person's own store of sign-ins (a file
/// on Linux, the Keychain on a Mac), where nothing of githost's belongs. A credential refused is a
/// connection that failed, and nothing is recorded.
pub fn token(socket: &str, nonce: &str) -> i32 {
    let token = ask(socket, nonce, Asker::Mcp).map_or_else(
        |e| {
            eprintln!("githost-runner token: {e}");
            REFUSED.to_string()
        },
        |(_, token)| token,
    );
    println!("{}", headers(&token));
    0
}

/// What `token` gives when the runner can't give the session's token: not a credential githost knows.
pub const REFUSED: &str = "githost-runner-gave-no-token";

fn headers(token: &str) -> serde_json::Value {
    serde_json::json!({ "Authorization": format!("Bearer {token}") })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_home_too_deep_for_a_socket_is_answered_in_a_folder_nobody_else_can_open() {
        use std::os::unix::fs::PermissionsExt;
        let d = crate::util::TestDir::new("deep-socket");
        let home = d.join("x".repeat(100));
        let at = crate::config::short_socket(&home);
        let addr = at.display().to_string();
        serve(&addr, |nonce, _| Ok((nonce.to_string(), "t".into()))).unwrap();
        assert_eq!(
            ask(&addr, "n", Asker::Git),
            Ok(("n".to_string(), "t".to_string()))
        );
        // Nobody else is asked there, nor told anything.
        assert!(reach(&addr, |s| peer(s) != Some(unsafe { libc::geteuid() })).is_err());
        assert!(answers(&addr, Duration::ZERO));
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(at.parent().unwrap()), 0o700);
        let _ = std::fs::remove_file(&at);

        // One that others can open, and a link, aren't taken as ours.
        let open = d.join("open");
        std::fs::create_dir(&open).unwrap();
        std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(private_dir(&open).is_err());
        let own = d.join("own");
        private_dir(&own).unwrap();
        private_dir(&own).unwrap();
        let link = d.join("link");
        std::os::unix::fs::symlink(&own, &link).unwrap();
        assert!(private_dir(&link).is_err());
    }

    #[test]
    fn a_word_left_for_the_agent_is_heard_once_and_by_no_subagent() {
        let d = crate::util::TestDir::new("left-word");
        let file = d.join("word");
        let tool = |more: &str| format!(r#"{{"tool_name":"Bash"{more}}}"#);
        assert_eq!(left_word(&file, tool("").as_bytes()), None);
        std::fs::write(&file, "\n\nit can't be read").unwrap();
        let subagents = tool(r#","agent_id":"a1""#);
        assert_eq!(left_word(&file, subagents.as_bytes()), None);
        // As githost's plugin asks for deliveries, in Claude Code 2.1.354.
        let plugins =
            r#"{"tool_name":"mcp__githost__take_delivery","tool_use_id":"toolu_plugin_5d79"}"#;
        assert_eq!(left_word(&file, plugins.as_bytes()), None);
        let said = left_word(&file, tool("").as_bytes()).unwrap();
        assert_eq!(
            said["hookSpecificOutput"],
            serde_json::json!({ "hookEventName": "PreToolUse", "additionalContext": "it can't be read" })
        );
        assert_eq!(left_word(&file, tool("").as_bytes()), None);
        assert_eq!(std::fs::read_dir(&*d).unwrap().count(), 0);
    }

    #[test]
    fn a_port_taken_for_a_moment_is_waited_for() {
        let other = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let at = other.local_addr().unwrap().to_string();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            drop(other);
        });
        assert_eq!(listen(&at).unwrap().local_addr().unwrap().to_string(), at);
    }

    #[test]
    fn the_mcp_helper_gives_a_header_when_the_runner_cant_answer() {
        let gone = std::env::temp_dir().join(format!("githostd-no-runner-{}", std::process::id()));
        assert_eq!(token(&gone.display().to_string(), "nonce"), 0);
        assert_eq!(
            headers(REFUSED),
            serde_json::json!({ "Authorization": "Bearer githost-runner-gave-no-token" })
        );
    }

    #[test]
    fn a_proxy_user_part_is_sent_as_its_basic_credentials() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"user:pa ss"), "dXNlcjpwYSBzcw==");
        assert_eq!(percent_decode("a%3Ab%20c%2"), b"a:b c%2");
    }

    #[test]
    fn the_runner_hears_which_helper_asks() {
        let helper = serve("tcp:127.0.0.1:0", |_, by| {
            Ok(("o/a".to_string(), format!("{by:?}")))
        })
        .unwrap();
        for by in [Asker::Git, Asker::Mcp] {
            let (_, said) = ask(&helper, "mine", by).unwrap();
            assert_eq!(said, format!("{by:?}"));
        }
    }

    #[test]
    fn the_helper_is_reached_through_an_http_proxy_when_not_directly() {
        // A proxy that tunnels to the helper, as the sandbox's does.
        let helper = serve("tcp:127.0.0.1:0", |n, _| {
            if n == "mine" {
                Ok(("o/a".to_string(), "t".to_string()))
            } else {
                Err(NOT_HERE.to_string())
            }
        })
        .unwrap();
        let target = helper.strip_prefix("tcp:").unwrap().to_string();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy = format!("http://u:p@{}", l.local_addr().unwrap());
        let want = target.clone();
        std::thread::spawn(move || {
            let (c, _) = l.accept().unwrap();
            let mut r = BufReader::new(c.try_clone().unwrap());
            let mut first = String::new();
            r.read_line(&mut first).unwrap();
            assert_eq!(first.trim(), format!("CONNECT {want} HTTP/1.1"));
            let mut auth = false;
            loop {
                let mut l = String::new();
                r.read_line(&mut l).unwrap();
                auth |= l.trim() == format!("Proxy-Authorization: Basic {}", base64(b"u:p"));
                if l.trim().is_empty() {
                    break;
                }
            }
            assert!(auth);
            (&c).write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .unwrap();
            let up = std::net::TcpStream::connect(&want).unwrap();
            let (mut a, mut b) = (c.try_clone().unwrap(), up.try_clone().unwrap());
            std::thread::spawn(move || std::io::copy(&mut b, &mut a));
            let mut r = r;
            let mut up = up;
            let _ = std::io::copy(&mut r, &mut up);
        });
        let s = through_proxy(&proxy, &target).unwrap();
        (&s).write_all(b"{\"nonce\":\"mine\"}\n").unwrap();
        let mut line = String::new();
        BufReader::new(&s).read_line(&mut line).unwrap();
        assert!(line.contains("\"token\":\"t\""), "{line}");
        let s = through_proxy(&proxy, &target);
        assert!(s.is_err(), "the proxy took one tunnel only");
    }

    #[test]
    fn closed_its_port_is_free_for_the_next_version() {
        let at = serve("tcp:127.0.0.1:0", |_, _| Err(NOT_HERE.to_string())).unwrap();
        let a = at.strip_prefix("tcp:").unwrap().to_string();
        close_where(|x| x.to_string() == a);
        let mut bound = None;
        for _ in 0..50 {
            bound = std::net::TcpListener::bind(&a).ok();
            if bound.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(bound.is_some(), "{a} is still held");
    }
}
