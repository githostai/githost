//! The machine door's `/port`: a browser's request for an app that listens in the machine, carried to it
//! as the browser would have sent it on the machine itself, and the app's answer carried back byte for byte.
//!
//! Who may ask, and what the browser's request may be, is settled before here (githost's ports Worker). What's
//! settled here is what only the machine knows: that a program of the person's listens there, on 127.0.0.1 or
//! ::1, and that it isn't githost's own (ports.rs).
//!
//! The app sees `Host: localhost:<port>`, since development servers refuse a name they don't know (Vite's
//! `allowedHosts`, Rails' `config.hosts`). The page's `Origin` comes saying the same (the ports Worker's headers.ts).

use std::io::{BufReader, Read, Write};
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
    app.write_all(r.buffer())?;
    // An event stream or a live connection may be quiet for as long as it likes.
    r.get_ref().set_read_timeout(None)?;
    let mut from = r.into_inner();
    let mut to_app = app.try_clone()?;
    let sending = std::thread::spawn(move || {
        let _ = std::io::copy(&mut from, &mut to_app);
        // The browser went away, or closed its live connection: the app hears it.
        let _ = to_app.shutdown(std::net::Shutdown::Both);
    });
    let mut buf = [0u8; 32 << 10];
    let mut answered = false;
    loop {
        match app.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                answered = true;
                if w.write_all(&buf[..n]).is_err() {
                    break;
                }
            }
        }
    }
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
        let door = crate::machine_door::Door::new("k3y", || Err("none".into()), Vec::new).unwrap();
        let at = crate::machine_door::serve(door, 0).unwrap();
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
