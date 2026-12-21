//! The machine door's `/port`: a browser's request for an app that listens in the machine, carried to it
//! as the browser would have sent it on the machine itself, and the app's answer carried back byte for byte.
//!
//! Who may ask, and what the browser's request may be, is settled before here (githost's ports Worker). What's
//! settled here is what only the machine knows: that a program of the person's listens there, on 127.0.0.1 or
//! ::1, and that it isn't githost's own (ports.rs).
//!
//! The connection the door was asked on is the runtime's, and it would send its next request down it, the door's
//! key in it, if it took the answer as done and the connection as open (workerd keeps a pool for each container
//! port). So the app is sent only this request's own body, whatever follows it is dropped, and the app's answer
//! always says `Connection: close` (program#474, 1232).
//!
//! The app sees `Host: localhost:<port>`, since development servers refuse a name they don't know (Vite's
//! `allowedHosts`, Rails' `config.hosts`). The page's `Origin` comes saying the same (the ports Worker's headers.ts).

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use crate::machine_door::{Head, plain_with};

/// The port asked for.
const PORT: &str = "x-githost-port";
/// The path and query the browser asked for.
const TARGET: &str = "x-githost-target";
/// The page's own `Origin`, under a name the door's guard doesn't refuse.
const ORIGIN: &str = "x-githost-app-origin";
/// On an answer that's githost's and not the app's, why: `none`, nothing of the person's listens there.
const SAYS: &str = "x-githost-app";
/// How long the app has to take a connection: it's on the same machine.
const CONNECT: Duration = Duration::from_secs(5);
/// The most an answer's head may be, as Node's own limit.
const MAX_HEAD: usize = 16 << 10;

/// How much of what follows the request's head is its body.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Body {
    /// A live connection: all of it, both ways, for as long as it's open.
    All,
    Length(u64),
    Chunked,
}

fn body_of(h: &Head) -> Body {
    if h.header("upgrade").is_some() {
        Body::All
    } else if h
        .header("transfer-encoding")
        .is_some_and(|t| t.to_ascii_lowercase().contains("chunked"))
    {
        Body::Chunked
    } else {
        Body::Length(
            h.header("content-length")
                .and_then(|n| n.trim().parse().ok())
                .unwrap_or(0),
        )
    }
}

fn bad(what: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, what.to_string())
}

/// Exactly `n` bytes of `r` to `w`.
fn copy_exactly(r: &mut impl BufRead, w: &mut impl Write, n: u64) -> std::io::Result<()> {
    if std::io::copy(&mut r.by_ref().take(n), w)? == n {
        Ok(())
    } else {
        Err(std::io::ErrorKind::UnexpectedEof.into())
    }
}

/// A line of at most `max` bytes, its end included, copied to `w`.
fn copy_line(r: &mut impl BufRead, w: &mut impl Write, max: u64) -> std::io::Result<Vec<u8>> {
    let mut line = Vec::new();
    r.by_ref().take(max).read_until(b'\n', &mut line)?;
    if !line.ends_with(b"\n") {
        return Err(bad("a line too long, or cut short"));
    }
    w.write_all(&line)?;
    Ok(line)
}

/// A chunked body, to its last chunk and its trailers, and nothing after.
fn copy_chunked(r: &mut impl BufRead, w: &mut impl Write) -> std::io::Result<()> {
    loop {
        let line = copy_line(r, w, 4096)?;
        let size = std::str::from_utf8(&line)
            .ok()
            .and_then(|l| l.split([';', '\r', '\n']).next())
            .and_then(|n| u64::from_str_radix(n.trim(), 16).ok())
            .ok_or_else(|| bad("a chunk's size"))?;
        if size == 0 {
            while copy_line(r, w, 8192)?.len() > 2 {}
            return Ok(());
        }
        copy_exactly(r, w, size + 2)?;
    }
}

/// The request's own body to the app, as `body` says.
fn send_body(r: &mut impl BufRead, w: &mut impl Write, body: Body) -> std::io::Result<()> {
    match body {
        Body::All => std::io::copy(r, w).map(|_| ()),
        Body::Length(n) => copy_exactly(r, w, n),
        Body::Chunked => copy_chunked(r, w),
    }
}

/// The end of a head in `buf`: where what follows it starts.
fn head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

/// The app's head as it goes on, with its status: none of githost's names, and `Connection: close` on the final
/// one unless it's a 101, which keeps its own.
fn answer_head(head: &[u8]) -> Option<(u16, Vec<u8>)> {
    let text = std::str::from_utf8(head).ok()?;
    let mut lines = text.split("\r\n");
    let status_line = lines.next()?;
    let status: u16 = status_line
        .strip_prefix("HTTP/1.")?
        .get(2..5)?
        .parse()
        .ok()?;
    let mut out = format!("{status_line}\r\n");
    for line in lines.filter(|l| !l.is_empty()) {
        let name = line
            .split(':')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let ours = name.starts_with("x-githost-");
        let connection = name == "connection" || name == "keep-alive";
        if !ours && (status == 101 || !connection) {
            out.push_str(line);
            out.push_str("\r\n");
        }
    }
    // Only the final head says what becomes of the connection: a 100 or 103 doesn't.
    if status >= 200 && status != 101 {
        out.push_str("Connection: close\r\n");
    }
    out.push_str("\r\n");
    Some((status, out.into_bytes()))
}

/// The app's answer to `w`: each head as `answer_head` has it (a 100 or 103 comes before the real one), then the
/// rest as it comes. False when the app sent nothing an HTTP client could read, and `w` has had nothing.
fn answer(app: &mut impl Read, w: &mut impl Write) -> std::io::Result<bool> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 32 << 10];
    loop {
        let end = loop {
            if let Some(end) = head_end(&buf) {
                break end;
            }
            if buf.len() > MAX_HEAD {
                return Ok(false);
            }
            match app.read(&mut chunk)? {
                0 => return Ok(false),
                n => buf.extend_from_slice(&chunk[..n]),
            }
        };
        let Some((status, head)) = answer_head(&buf[..end]) else {
            return Ok(false);
        };
        w.write_all(&head)?;
        buf.drain(..end);
        if status == 101 || status >= 200 {
            break;
        }
    }
    w.write_all(&buf)?;
    loop {
        match app.read(&mut chunk) {
            Ok(0) | Err(_) => return Ok(true),
            Ok(n) => {
                if w.write_all(&chunk[..n]).is_err() {
                    return Ok(true);
                }
            }
        }
    }
}

/// The request the app is sent: `h` as the browser sent it, without what's githost's.
fn request(h: &Head, port: u16, target: &str) -> Vec<u8> {
    let upgrade = h.header("upgrade").is_some();
    let mut out = format!(
        "{} {target} HTTP/1.1\r\nHost: localhost:{port}\r\n",
        h.method
    );
    for (name, value) in &h.headers {
        let lower = name.to_ascii_lowercase();
        if lower == ORIGIN {
            out.push_str(&format!("Origin: {value}\r\n"));
        } else if lower != "host"
            && lower != "connection"
            && !lower.starts_with("x-githost-")
            // Cloudflare adds its own on the way here (`cf-worker`, which names githost's Worker).
            && !lower.starts_with("cf-")
        {
            out.push_str(&format!("{name}: {value}\r\n"));
        }
    }
    // One request a connection, so the app's answer ends where its connection does.
    out.push_str(if upgrade {
        "Connection: Upgrade\r\n\r\n"
    } else {
        "Connection: close\r\n\r\n"
    });
    out.into_bytes()
}

/// A connection to what listens on `port`, on either loopback address.
fn connect(port: u16) -> Option<TcpStream> {
    [
        std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, port)),
    ]
    .iter()
    .find_map(|a| TcpStream::connect_timeout(a, CONNECT).ok())
}

/// Carry one request, its body and its answer, until either end is done.
pub(crate) fn carry(h: &Head, r: BufReader<TcpStream>, mut w: TcpStream) -> std::io::Result<()> {
    let port = h
        .header(PORT)
        .and_then(|p| p.parse::<u16>().ok())
        .filter(|p| *p != 0);
    let target = h
        .header(TARGET)
        .filter(|t| t.starts_with('/') && t.bytes().all(|b| b.is_ascii_graphic()));
    let (Some(port), Some(target)) = (port, target) else {
        return w.write_all(&plain_with(400, "a port and a path", &[]));
    };
    let app = if crate::ports::is_githosts(port) {
        None
    } else {
        connect(port)
    };
    let Some(mut app) = app else {
        return w.write_all(&plain_with(
            502,
            &format!("nothing is listening on port {port}"),
            &[(SAYS, "none")],
        ));
    };
    app.set_nodelay(true)?;
    w.set_nodelay(true)?;
    app.write_all(&request(h, port, target))?;
    // An event stream or a live connection may be quiet for as long as it likes.
    r.get_ref().set_read_timeout(None)?;
    let body = body_of(h);
    let mut from = r;
    let mut to_app = app.try_clone()?;
    let sending = std::thread::spawn(move || {
        let _ = send_body(&mut from, &mut to_app, body);
        // Whatever follows the body was never the app's: read to its end and dropped.
        let _ = std::io::copy(&mut from, &mut std::io::sink());
        // The browser went away, or closed its live connection: the app hears it.
        let _ = to_app.shutdown(std::net::Shutdown::Both);
    });
    let answered = answer(&mut app, &mut w).unwrap_or(true);
    if !answered {
        // It took the connection and closed it: an app on its way down, or one that doesn't speak HTTP.
        let _ = w.write_all(&plain_with(
            502,
            &format!("what listens on port {port} closed the connection without an answer"),
            &[(SAYS, "closed")],
        ));
    }
    // Ends the other direction's read too.
    let _ = w.shutdown(std::net::Shutdown::Both);
    let _ = app.shutdown(std::net::Shutdown::Both);
    let _ = sending.join();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_app_sees_the_browsers_request_and_nothing_of_githosts() {
        let h = |name: &str, value: &str| (name.to_string(), value.to_string());
        let head = Head {
            method: "POST".into(),
            path: "/port".into(),
            query: Vec::new(),
            headers: vec![
                h("Host", "door"),
                h("x-githost-door", "k3y"),
                h("X-Githost-Port", "5173"),
                h("x-githost-app-origin", "http://localhost:5173"),
                h("CF-Worker", "githost.example"),
                h("Cookie", "theirs=1"),
                h("Connection", "keep-alive"),
                h("Content-Length", "3"),
            ],
        };
        assert_eq!(
            String::from_utf8(request(&head, 5173, "/a?b=%20")).unwrap(),
            "POST /a?b=%20 HTTP/1.1\r\nHost: localhost:5173\r\n\
             Origin: http://localhost:5173\r\n\
             Cookie: theirs=1\r\n\
             Content-Length: 3\r\nConnection: close\r\n\r\n"
        );
    }

    /// A machine with no folder: `/port` needs none.
    #[cfg(target_os = "linux")]
    struct Nowhere;

    #[cfg(target_os = "linux")]
    impl crate::machine_door::Machine for Nowhere {
        fn folder(&self, _: Option<&str>) -> Result<std::path::PathBuf, String> {
            Err("none".into())
        }
        fn env(&self, _: Option<&str>) -> Result<Vec<(String, String)>, String> {
            Ok(Vec::new())
        }
    }

    fn head(headers: &[(&str, &str)]) -> Head {
        Head {
            method: "POST".into(),
            path: "/port".into(),
            query: Vec::new(),
            headers: headers
                .iter()
                .map(|(n, v)| (n.to_string(), v.to_string()))
                .collect(),
        }
    }

    #[test]
    fn the_app_is_sent_its_own_body_and_nothing_after_it() {
        let next = "GET /files HTTP/1.1\r\nx-githost-door: k3y\r\n\r\n";
        for (headers, sent, body) in [
            (vec![("Content-Length", "5")], "hello", Body::Length(5)),
            (vec![], "", Body::Length(0)),
            (
                vec![("Transfer-Encoding", "chunked")],
                "5;x=y\r\nhello\r\n1\r\n!\r\n0\r\nT: 1\r\n\r\n",
                Body::Chunked,
            ),
        ] {
            let h = head(&headers);
            assert_eq!(body_of(&h), body);
            let input = format!("{sent}{next}");
            let mut r = BufReader::new(input.as_bytes());
            let mut to_app = Vec::new();
            send_body(&mut r, &mut to_app, body).unwrap();
            assert_eq!(String::from_utf8(to_app).unwrap(), sent);
            let mut rest = String::new();
            r.read_to_string(&mut rest).unwrap();
            assert_eq!(rest, next);
        }
        assert_eq!(body_of(&head(&[("Upgrade", "websocket")])), Body::All);
        // Cut short, or not chunks at all: an error, and nothing more is read as the body.
        let mut out = Vec::new();
        assert!(send_body(&mut BufReader::new(&b"3"[..]), &mut out, Body::Length(5)).is_err());
        assert!(send_body(&mut BufReader::new(&b"zz\r\n"[..]), &mut out, Body::Chunked).is_err());
    }

    #[test]
    fn the_apps_answer_always_closes_and_says_nothing_as_githost() {
        let said = |app: &str| {
            let mut out = Vec::new();
            let ok = answer(&mut app.as_bytes(), &mut out).unwrap();
            (ok, String::from_utf8(out).unwrap())
        };
        assert_eq!(
            said(
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\
                 Keep-Alive: timeout=5\r\nX-Githost-App: asleep\r\n\r\nhi"
            ),
            (
                true,
                "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi".into()
            )
        );
        assert_eq!(
            said("HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n"),
            (
                true,
                "HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n\
                 HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"
                    .into()
            )
        );
        let upgrade = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\
                       Connection: Upgrade\r\n\r\nframes";
        assert_eq!(said(upgrade), (true, upgrade.into()));
        assert_eq!(said(""), (false, String::new()));
        assert_eq!(said("SSH-2.0-OpenSSH\r\n\r\n"), (false, String::new()));
        assert_eq!(said("HTTP/1.1 200 OK\r\n"), (false, String::new()));
    }

    /// An app that answers with a length and leaves its connection open is never sent the request that comes
    /// after it on the door's connection, and the door's answer says the connection ends.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_request_after_the_apps_answer_never_reaches_the_app() {
        let script = r#"
import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); s.listen(); print(s.getsockname()[1])
c, _ = s.accept(); d = b""
while b"\r\n\r\n" not in d: d += c.recv(65536)
c.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nhi")
c.settimeout(3)
try:
    while True:
        m = c.recv(65536)
        if not m: break
        d += m
except Exception: pass
print("heard", d.count(b"HTTP/1.1"), b"/files" in d)
"#;
        let mut app = std::process::Command::new("python3")
            .args(["-u", "-c", script])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut out = BufReader::new(app.stdout.take().unwrap());
        let mut said = String::new();
        out.read_line(&mut said).unwrap();
        let port: u16 = said.trim().parse().unwrap();
        let door = crate::machine_door::Door::new("k3y", Nowhere).unwrap();
        let at = crate::machine_door::serve(door, std::net::Ipv4Addr::LOCALHOST.into(), 0).unwrap();
        let mut s = TcpStream::connect(("127.0.0.1", at)).unwrap();
        s.write_all(
            format!(
                "GET /port HTTP/1.1\r\nHost: door\r\nx-githost-door: k3y\r\nx-githost-port: {port}\r\n\
                 x-githost-target: /\r\n\r\n"
            )
            .as_bytes(),
        )
        .unwrap();
        let mut answer = vec![0u8; 4096];
        let n = s.read(&mut answer).unwrap();
        let answer = String::from_utf8_lossy(&answer[..n]).to_string();
        assert!(answer.contains("Connection: close\r\n"), "{answer}");
        assert!(!answer.contains("keep-alive"), "{answer}");
        // The pool's next request, on the same connection.
        let _ = s.write_all(b"GET /files HTTP/1.1\r\nHost: door\r\nx-githost-door: k3y\r\n\r\n");
        let mut heard = String::new();
        out.read_line(&mut heard).unwrap();
        let _ = app.wait();
        assert_eq!(heard.trim(), "heard 1 False");
    }

    /// An app of the person's, which says back what it was sent, on `host`.
    #[cfg(target_os = "linux")]
    fn app(host: &str) -> (std::process::Child, u16) {
        let mut app = std::process::Command::new("python3")
            .args([
                "-u",
                "-c",
                "import socket,sys\n\
                 v6=':' in sys.argv[1]\n\
                 s=socket.socket(socket.AF_INET6 if v6 else socket.AF_INET)\n\
                 s.bind((sys.argv[1],0));s.listen();print(s.getsockname()[1])\n\
                 while True:\n\
                 \x20c,_=s.accept();d=b''\n\
                 \x20while b'\\r\\n\\r\\n' not in d or not d.endswith(b'END'): d+=c.recv(65536)\n\
                 \x20c.sendall(b'HTTP/1.1 200 OK\\r\\nSet-Cookie: a=b\\r\\nConnection: close\\r\\n\\r\\n'+d);c.close()",
                host,
            ])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut said = String::new();
        std::io::BufRead::read_line(&mut BufReader::new(app.stdout.take().unwrap()), &mut said)
            .unwrap();
        (app, said.trim().parse().unwrap())
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_request_and_its_answer_are_carried_and_githosts_ports_are_not() {
        let door = crate::machine_door::Door::new("k3y", Nowhere).unwrap();
        let at = crate::machine_door::serve(door, std::net::Ipv4Addr::LOCALHOST.into(), 0).unwrap();
        let ask = |port: u16| {
            let mut s = TcpStream::connect(("127.0.0.1", at)).unwrap();
            s.write_all(
                format!(
                    "POST /port HTTP/1.1\r\nHost: door\r\nx-githost-door: k3y\r\nx-githost-port: {port}\r\n\
                     x-githost-target: /form?x=1\r\nContent-Length: 200003\r\n\r\n"
                )
                .as_bytes(),
            )
            .unwrap();
            // The answer may come before a refused body is read.
            let _ = s.write_all(&vec![b'x'; 200_000]);
            let _ = s.write_all(b"END");
            let mut out = Vec::new();
            let _ = s.read_to_end(&mut out);
            String::from_utf8_lossy(&out).to_string()
        };
        for host in ["127.0.0.1", "::1"] {
            let (mut app, port) = app(host);
            let said = ask(port);
            let _ = app.kill();
            let _ = app.wait();
            assert!(said.starts_with("HTTP/1.1 200 OK\r\nSet-Cookie: a=b\r\n"));
            assert!(said.contains("POST /form?x=1 HTTP/1.1\r\n"));
            assert!(said.len() > 200_000 && said.ends_with("END"));
            assert!(!said.contains("k3y"));
            // Gone now, and said to be nothing of the app's.
            assert!(ask(port).contains("x-githost-app: none"));
        }
        assert!(ask(at).contains("x-githost-app: none"));
    }
}
