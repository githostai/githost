//! A page's call into the machine door of a person's own computer (program#474), which nothing can reach
//! into: githost asks down the runner's own socket (socket.rs, a `door` frame with what the page asked), and
//! the runner dials back once, `GET /api/runner/door/<id>`, a WebSocket of its own for that one call. On it:
//!
//! - **A call that answers** (ls, file, tar, changes…): githost sends the body, if any, as binary messages
//!   and then `{"end":true}`; the runner asks its own door at 127.0.0.1 and sends back `{"status","headers"}`,
//!   the answer's body as binary messages, and `{"end":true}`.
//! - **A live one** (shell, follow, watch, tunnel): the runner opens the door's WebSocket and passes every
//!   message both ways as it came. A door that refuses it closes the dial-back with `4000 + its status`.
//!
//! The door's key is the runner's own (machine_door.rs own_key), added here and never sent to githost. A
//! dial-back is made once: one that's late finds githost has stopped waiting (the queue's 10 s), with no retry
//! and nothing said: a computer that slept with a page open has one for each call the page made meanwhile.
use std::io::{ErrorKind, Read, Write};
use std::net::TcpStream;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::json;
use tungstenite::client::IntoClientRequest;
use tungstenite::protocol::CloseFrame;
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::socket::{NotConnected, Socket};

/// What a page asked of the door, as githost's queue passes it on: the door's own path and query, from its
/// allow-list, and the headers it lets through.
#[derive(Deserialize, Debug, Clone)]
pub struct Asked {
    pub method: String,
    /// `/<op>?<query>`, as the door takes it.
    pub path: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    /// A live connection: the door's WebSocket.
    #[serde(default)]
    pub upgrade: bool,
    /// Whether a body comes on the dial-back before `{"end":true}`.
    #[serde(default)]
    pub body: bool,
}

/// Most a body sent to the door may be: the door's own largest write is smaller.
const MAX_BODY: usize = 64 << 20;
/// How much of an answer goes in one message.
const CHUNK: usize = 64 << 10;
/// How long one side is listened to before the other is.
const TICK: Duration = Duration::from_millis(20);
/// Longest the door may go without sending anything on a call that answers.
const DOOR_QUIET: Duration = Duration::from_secs(180);

fn quiet_door(e: &std::io::Error) -> String {
    if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) {
        format!("the door sent nothing for {} s", DOOR_QUIET.as_secs())
    } else {
        e.to_string()
    }
}

/// A live connection nothing passes on is pinged, so nothing between takes it for gone.
const PING_EVERY: Duration = Duration::from_secs(30);

/// The port this runner's door took: any free one, since a computer may run several githost-runners (one for
/// each project, runners.md), and nothing outside reaches it by number.
static AT: OnceLock<u16> = OnceLock::new();

/// Note the port the door was bound to (runner.rs open_machine_door).
pub fn door_at(port: u16) {
    let _ = AT.set(port);
}

fn port() -> u16 {
    AT.get().copied().unwrap_or(crate::machine_door::PORT)
}

/// Answer one `door` frame on a thread of its own. What goes wrong is said on stderr: githost already
/// answers the page for a dial-back that never comes.
pub fn answer(url: String, token: String, asked: Asked) {
    std::thread::spawn(move || {
        if let Err(e) = bridge(&url, &token, &asked) {
            eprintln!("githost-runner: a call into the machine door: {e}");
        }
    });
}

fn bridge(url: &str, token: &str, asked: &Asked) -> Result<(), String> {
    if !asked.path.starts_with('/') || asked.path.contains(['\r', '\n', ' ']) {
        return Err("a path the door doesn't take".into());
    }
    if asked.method.is_empty() || !asked.method.bytes().all(|b| b.is_ascii_uppercase()) {
        return Err("a method the door doesn't take".into());
    }
    let mut back = match crate::socket::connect(url, token) {
        Ok(back) => back,
        Err(e) if came_late(&e) => return Ok(()),
        Err(e) => return Err(e.said),
    };
    set_tick(&back, Some(TICK))?;
    let key = crate::machine_door::own_key();
    if asked.upgrade {
        live(&mut back, asked, key)
    } else {
        answered(&mut back, asked, key)
    }
}

/// githost has no such call any more: it stopped waiting, and has answered the page.
fn came_late(e: &NotConnected) -> bool {
    e.status == Some(404)
}

fn set_tick(ws: &Socket, tick: Option<Duration>) -> Result<(), String> {
    let tcp = match ws.get_ref() {
        MaybeTlsStream::Plain(s) => s,
        MaybeTlsStream::Rustls(s) => s.get_ref(),
        _ => return Err("an unexpected stream".into()),
    };
    tcp.set_read_timeout(tick).map_err(|e| e.to_string())
}

fn waiting(e: &tungstenite::Error) -> bool {
    matches!(e, tungstenite::Error::Io(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut))
}

/// The headers passed to the door: githost's, with its key put in, and nothing that frames the request.
fn headers_for(asked: &Asked, key: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = asked
        .headers
        .iter()
        .filter(|(n, _)| {
            let n = n.to_ascii_lowercase();
            !matches!(
                n.as_str(),
                "host"
                    | "content-length"
                    | "transfer-encoding"
                    | "connection"
                    | "upgrade"
                    | "origin"
                    | "x-githost-door"
            ) && !n.starts_with("sec-websocket-")
        })
        .filter(|(n, v)| !n.contains(['\r', '\n', ':']) && !v.contains(['\r', '\n']))
        .cloned()
        .collect();
    out.push(("x-githost-door".into(), key.into()));
    out
}

/// A call that answers: the body first, then the door asked, and its answer sent back in pieces.
fn answered(back: &mut Socket, asked: &Asked, key: &str) -> Result<(), String> {
    let mut body = Vec::new();
    if asked.body {
        let until = Instant::now() + Duration::from_secs(60);
        loop {
            match back.read() {
                Ok(Message::Binary(b)) => {
                    body.extend_from_slice(&b);
                    if body.len() > MAX_BODY {
                        return Err("a body larger than the door takes".into());
                    }
                }
                Ok(Message::Text(t)) if t.as_str().contains("\"end\"") => break,
                Ok(Message::Close(_)) => return Ok(()),
                Ok(_) => {}
                Err(e) if waiting(&e) => {
                    if Instant::now() > until {
                        return Err("githost never finished sending the body".into());
                    }
                }
                Err(e) => return Err(e.to_string()),
            }
        }
    }
    let mut door = TcpStream::connect(("127.0.0.1", port()))
        .map_err(|e| format!("the door at 127.0.0.1:{}: {e}", port()))?;
    let mut head = format!(
        "{} {} HTTP/1.1\r\nHost: 127.0.0.1\r\n",
        asked.method, asked.path
    );
    for (n, v) in headers_for(asked, key) {
        head.push_str(&format!("{n}: {v}\r\n"));
    }
    head.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    // A door that stops answering doesn't hold this thread for ever: a large tar still sends something
    // well within this between reads.
    door.set_read_timeout(Some(DOOR_QUIET))
        .map_err(|e| e.to_string())?;
    door.write_all(head.as_bytes())
        .and_then(|()| door.write_all(&body))
        .map_err(|e| e.to_string())?;

    // Its status and headers, then the rest as it comes: the door ends every answer by closing.
    let mut got = Vec::new();
    let mut buf = vec![0u8; CHUNK];
    let end = loop {
        let n = door.read(&mut buf).map_err(|e| quiet_door(&e))?;
        if n == 0 {
            return Err("the door closed before it answered".into());
        }
        got.extend_from_slice(&buf[..n]);
        if let Some(i) = got.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        if got.len() > 64 << 10 {
            return Err("an answer whose head never ends".into());
        }
    };
    let text = String::from_utf8_lossy(&got[..end]).to_string();
    let mut lines = text.split("\r\n");
    let status: u16 = lines
        .next()
        .and_then(|l| l.split(' ').nth(1))
        .and_then(|s| s.parse().ok())
        .ok_or("an answer with no status")?;
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(n, v)| (n.trim().to_ascii_lowercase(), v.trim().to_string()))
        .filter(|(n, _)| n != "connection" && n != "content-length")
        .collect();
    send(
        back,
        Message::text(json!({ "status": status, "headers": headers }).to_string()),
    )?;
    let rest = got[end + 4..].to_vec();
    if !rest.is_empty() {
        send(back, Message::binary(rest))?;
    }
    loop {
        let n = door.read(&mut buf).map_err(|e| quiet_door(&e))?;
        if n == 0 {
            break;
        }
        send(back, Message::binary(buf[..n].to_vec()))?;
    }
    send(back, Message::text(r#"{"end":true}"#))?;
    let _ = back.close(None);
    let _ = back.flush();
    Ok(())
}

/// Send, waiting while the socket is only busy.
fn send<S: Read + Write>(ws: &mut WebSocket<S>, m: Message) -> Result<(), String> {
    ws.send(m).map_err(|e| e.to_string())
}

/// A live connection: the door's WebSocket, and every message passed both ways as it came.
fn live(back: &mut Socket, asked: &Asked, key: &str) -> Result<(), String> {
    let url = format!("ws://127.0.0.1:{}{}", port(), asked.path);
    let mut req = url.into_client_request().map_err(|e| e.to_string())?;
    for (n, v) in headers_for(asked, key) {
        if let (Ok(n), Ok(v)) = (
            tungstenite::http::HeaderName::from_bytes(n.as_bytes()),
            tungstenite::http::HeaderValue::from_str(&v),
        ) {
            req.headers_mut().insert(n, v);
        }
    }
    if let Some((_, p)) = asked
        .headers
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case("sec-websocket-protocol"))
        && let Ok(v) = tungstenite::http::HeaderValue::from_str(p)
    {
        req.headers_mut().insert("Sec-WebSocket-Protocol", v);
    }
    let tcp = TcpStream::connect(("127.0.0.1", port()))
        .map_err(|e| format!("the door at 127.0.0.1:{}: {e}", port()))?;
    let mut door = match tungstenite::client(req, tcp) {
        Ok((ws, _)) => ws,
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))) => {
            let status = r.status().as_u16();
            let reason: String = r
                .body()
                .as_deref()
                .map(|b| String::from_utf8_lossy(b).chars().take(100).collect())
                .unwrap_or_default();
            let _ = back.close(Some(CloseFrame {
                code: CloseCode::from(4000 + status.min(999)),
                reason: reason.into(),
            }));
            let _ = back.flush();
            return Ok(());
        }
        Err(e) => return Err(e.to_string()),
    };
    door.get_ref()
        .set_read_timeout(Some(TICK))
        .map_err(|e| e.to_string())?;
    let mut pinged = Instant::now();
    loop {
        let mut quiet = true;
        match back.read() {
            Ok(Message::Close(f)) => {
                let _ = door.close(f);
                let _ = door.flush();
                return Ok(());
            }
            Ok(m @ (Message::Text(_) | Message::Binary(_))) => {
                quiet = false;
                door.send(m).map_err(|e| e.to_string())?;
            }
            Ok(_) => {}
            Err(e) if waiting(&e) => {}
            Err(e) => {
                let _ = door.close(None);
                return Err(e.to_string());
            }
        }
        match door.read() {
            Ok(Message::Close(f)) => {
                let _ = back.close(f);
                let _ = back.flush();
                return Ok(());
            }
            Ok(m @ (Message::Text(_) | Message::Binary(_))) => {
                quiet = false;
                back.send(m).map_err(|e| e.to_string())?;
            }
            Ok(_) => {}
            Err(e) if waiting(&e) => {}
            Err(e) => {
                let _ = back.close(None);
                return Err(e.to_string());
            }
        }
        if quiet && pinged.elapsed() > PING_EVERY {
            back.send(Message::Ping(Vec::new().into()))
                .map_err(|e| e.to_string())?;
            pinged = Instant::now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dial_back_that_comes_late_is_nothing_to_say_and_any_other_refusal_is() {
        let dialed = |status: &'static str| {
            let at = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("ws://{}/api/runner/door/d1", at.local_addr().unwrap());
            let githost = std::thread::spawn(move || {
                let (mut s, _) = at.accept().unwrap();
                let mut asked = Vec::new();
                while !asked.ends_with(b"\r\n\r\n") {
                    let mut b = [0];
                    s.read_exact(&mut b).unwrap();
                    asked.push(b[0]);
                }
                let head = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n");
                s.write_all(head.as_bytes()).unwrap();
            });
            let asked = Asked {
                method: "GET".into(),
                path: "/ls?path=".into(),
                headers: vec![],
                upgrade: false,
                body: false,
            };
            let said = bridge(&url, "ghn_x", &asked);
            githost.join().unwrap();
            said
        };
        assert_eq!(dialed("404 Not Found"), Ok(()));
        for status in ["401 Unauthorized", "503 Service Unavailable"] {
            assert_eq!(
                dialed(status),
                Err(format!("githost answered {status} to the channel"))
            );
        }
    }

    #[test]
    fn the_key_is_its_own_and_nothing_framing_passes() {
        let asked = Asked {
            method: "GET".into(),
            path: "/ls?path=".into(),
            headers: vec![
                ("x-githost-by".into(), "7".into()),
                ("x-githost-door".into(), "theirs".into()),
                ("Host".into(), "evil".into()),
                ("Content-Length".into(), "9".into()),
                ("x-bad\r\nx-more".into(), "1".into()),
                ("if-none-match".into(), "\"a\"\r\nx-more: 1".into()),
            ],
            upgrade: false,
            body: false,
        };
        assert_eq!(
            headers_for(&asked, "mine"),
            vec![
                ("x-githost-by".to_string(), "7".to_string()),
                ("x-githost-door".to_string(), "mine".to_string()),
            ]
        );
    }
}
