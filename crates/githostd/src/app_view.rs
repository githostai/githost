//! The machine door's `/view`: an app that runs in the machine, seen from githost's page without an address of
//! its own (program#489). The image's own Chrome (browsers/browsers.ts) opens `http://localhost:<port>` in here,
//! as its person's browser would on their own computer, and what it draws goes to the page as pictures. What the
//! person does on the picture comes back and is done in that Chrome.
//!
//! One WebSocket, one Chrome: it's started for the view and ends with it, so a machine nobody is looking at runs
//! none. Chrome sends a picture only when something in the page changed, and the next one only once the page has
//! drawn those before (`drawn`), so a slow line gets fewer pictures and never old ones.
//!
//! Only what a person does in the view is use of the machine. A picture isn't: an app with a clock in it would keep
//! the machine up for as long as a tab was open.
//!
//! - Binary frames to the page: a picture each, a JPEG of the whole view.
//! - Text frames to the page: `{"at":"/path"}`, where the app is now, with `"away":"https://…"` in its place when a
//!   link led to another site; `{"nothing":true}`, nothing answers on the port; `{"said":text}`, the app put up a
//!   message box, which is answered at once so the app goes on; `{"ended":why}`, there's no view: `no-browser`,
//!   this image has no Chrome, `githosts`, the port is githost's own, or `failed`.
//! - Text frames from the page: `{"drawn":true}` for each picture; `{"size":[width,height,scale]}`; `{"show":bool}`,
//!   whether anybody can see it; `{"dark":bool}`; `{"go":"/path"}`; `{"reload":true}`; `{"back":true}`;
//!   `{"mouse":{do,x,y,button,buttons,clicks,mods}}`, `do` being `down`, `up` or `move`;
//!   `{"wheel":{x,y,dx,dy,mods}}`; `{"key":{down,key,code,number,text,mods}}`; `{"text":words}`. Places are in the
//!   app's own pixels, and `mods` is DevTools' sum: 1 Alt, 2 Control, 4 Meta, 8 Shift.

use std::collections::VecDeque;
use std::net::TcpStream;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};

use crate::machine_door::{Door, Use};

/// Where the image's Chrome is asked for (browsers.ts).
const BROWSER_ENV: &str = "GITHOST_BROWSER";
/// The most a page may send at once: words pasted are the longest thing it does.
const MAX_FROM_PAGE: usize = 1 << 20;
/// How long Chrome has to start and open a tab. browsers.ts gives it 30 s itself.
const START: Duration = Duration::from_secs(35);
/// How good a picture is, of 100: text is still sharp here, at about half the bytes of 95.
const QUALITY: u8 = 80;
/// The ids of the calls whose answers are read.
const TAB: u64 = 1;
const ATTACH: u64 = 2;
const OPEN: u64 = 3;

/// What the page asked for as it opened the view.
pub struct Asked {
    pub port: u16,
    pub path: String,
    pub size: Size,
    pub dark: bool,
}

/// The view's size in the app's own pixels, and how many of the screen's each one is.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Size {
    width: u32,
    height: u32,
    scale: f64,
}

impl Size {
    /// Kept to what a screen can be: Chrome holds every pixel of it in memory.
    pub fn new(width: f64, height: f64, scale: f64) -> Self {
        let side = |v: f64| {
            if v.is_finite() {
                v.clamp(200.0, 2560.0) as u32
            } else {
                800
            }
        };
        Self {
            width: side(width),
            height: side(height),
            scale: if scale.is_finite() {
                scale.clamp(1.0, 2.0)
            } else {
                1.0
            },
        }
    }
}

/// `path` on the app, or its first page when that isn't a path: a page never names another site here.
fn address(port: u16, path: &str) -> String {
    let path = if path.starts_with('/') { path } else { "/" };
    format!("http://localhost:{port}{path}")
}

/// Where `url` is, as the page is told.
fn place(port: u16, url: &str) -> Value {
    for host in ["localhost", "127.0.0.1", "[::1]"] {
        if let Some(rest) = url.strip_prefix(&format!("http://{host}:{port}"))
            && (rest.is_empty() || rest.starts_with(['/', '?', '#']))
        {
            return json!({ "at": if rest.is_empty() { "/" } else { rest } });
        }
    }
    json!({ "away": url })
}

/// What a frame from the page comes to.
#[derive(Debug, PartialEq)]
enum Does {
    /// The oldest picture it hadn't drawn is drawn.
    Drawn,
    Size(Size),
    Show(bool),
    /// A call to Chrome as it is, and whether a person did something by it.
    Call(&'static str, Value, bool),
    Go(String),
}

/// DevTools' names for a mouse's buttons, and no others.
fn button(v: &Value) -> &'static str {
    match v.as_str() {
        Some("left") => "left",
        Some("middle") => "middle",
        Some("right") => "right",
        _ => "none",
    }
}

fn read(text: &str) -> Option<Does> {
    let v: Value = serde_json::from_str(text).ok()?;
    let (what, v) = v.as_object()?.iter().next()?;
    let number = |name: &str| v[name].as_f64().unwrap_or(0.0);
    let count = |name: &str| v[name].as_u64().unwrap_or(0);
    Some(match what.as_str() {
        "drawn" => Does::Drawn,
        "size" => Does::Size(Size::new(
            v[0].as_f64()?,
            v[1].as_f64()?,
            v[2].as_f64().unwrap_or(1.0),
        )),
        "show" => Does::Show(v.as_bool()?),
        "dark" => Does::Call("Emulation.setEmulatedMedia", scheme(v.as_bool()?), false),
        "go" => Does::Go(v.as_str()?.to_string()),
        "reload" => Does::Call("Page.reload", json!({}), true),
        "back" => Does::Call(
            "Runtime.evaluate",
            json!({ "expression": "history.back()" }),
            true,
        ),
        "mouse" => {
            let (kind, act) = match v["do"].as_str()? {
                "down" => ("mousePressed", true),
                "up" => ("mouseReleased", true),
                "move" => ("mouseMoved", false),
                _ => return None,
            };
            Does::Call(
                "Input.dispatchMouseEvent",
                json!({
                    "type": kind, "x": number("x"), "y": number("y"), "button": button(&v["button"]),
                    "buttons": count("buttons"), "clickCount": count("clicks"), "modifiers": count("mods"),
                }),
                act,
            )
        }
        "wheel" => Does::Call(
            "Input.dispatchMouseEvent",
            json!({
                "type": "mouseWheel", "x": number("x"), "y": number("y"),
                "deltaX": number("dx"), "deltaY": number("dy"), "modifiers": count("mods"),
            }),
            true,
        ),
        "key" => {
            let text = v["text"].as_str().unwrap_or("");
            let kind = match (v["down"].as_bool()?, text) {
                (false, _) => "keyUp",
                (true, "") => "rawKeyDown",
                (true, _) => "keyDown",
            };
            let mut call = json!({
                "type": kind, "key": v["key"].as_str()?, "code": v["code"].as_str().unwrap_or(""),
                "windowsVirtualKeyCode": count("number"), "modifiers": count("mods"),
            });
            if kind == "keyDown" {
                call["text"] = json!(text);
            }
            Does::Call("Input.dispatchKeyEvent", call, true)
        }
        "text" => Does::Call("Input.insertText", json!({ "text": v.as_str()? }), true),
        _ => return None,
    })
}

fn scheme(dark: bool) -> Value {
    let value = if dark { "dark" } else { "light" };
    json!({ "features": [{ "name": "prefers-color-scheme", "value": value }] })
}

/// What's to be sent: to Chrome, and to the page.
#[derive(Default)]
struct Out {
    chrome: Vec<Value>,
    page: Vec<Message>,
}

/// One view of one app: what's known of its Chrome, and what each thing heard comes to.
struct View {
    asked: Asked,
    /// Chrome's name for this tab, on every call about it, once it's attached.
    tab: Option<String>,
    /// The tab's main frame, which has the tab's own id.
    frame: String,
    calls: u64,
    shown: bool,
    /// Pictures sent that the page hasn't said it drew, by Chrome's number for each.
    undrawn: VecDeque<Value>,
    /// Whether the app's first page has come: what was before isn't somewhere to go back to.
    begun: bool,
}

impl View {
    fn new(asked: Asked) -> Self {
        Self {
            asked,
            tab: None,
            frame: String::new(),
            calls: OPEN,
            shown: true,
            undrawn: VecDeque::new(),
            begun: false,
        }
    }

    fn call(&mut self, out: &mut Out, method: &str, params: Value) {
        self.calls += 1;
        self.call_as(out, self.calls, method, params);
    }

    fn call_as(&self, out: &mut Out, id: u64, method: &str, params: Value) {
        let mut call = json!({ "id": id, "method": method, "params": params });
        if let Some(tab) = &self.tab {
            call["sessionId"] = json!(tab);
        }
        out.chrome.push(call);
    }

    fn start(&mut self) -> Out {
        let mut out = Out::default();
        self.call_as(
            &mut out,
            TAB,
            "Target.createTarget",
            json!({ "url": "about:blank" }),
        );
        out
    }

    /// The tab at its size, and its pictures begun.
    fn sized(&mut self, out: &mut Out) {
        let Size {
            width,
            height,
            scale,
        } = self.asked.size;
        self.call(
            out,
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": width, "height": height, "deviceScaleFactor": scale, "mobile": false }),
        );
        self.pictures(out);
    }

    fn pictures(&mut self, out: &mut Out) {
        // Those sent before a stop are never asked after again.
        self.undrawn.clear();
        self.call(out, "Page.stopScreencast", json!({}));
        if !self.shown {
            return;
        }
        let Size {
            width,
            height,
            scale,
        } = self.asked.size;
        self.call(
            out,
            "Page.startScreencast",
            json!({
                "format": "jpeg", "quality": QUALITY,
                "maxWidth": (f64::from(width) * scale).ceil(), "maxHeight": (f64::from(height) * scale).ceil(),
            }),
        );
    }

    fn open(&mut self, out: &mut Out, path: &str) {
        let url = address(self.asked.port, path);
        self.call_as(out, OPEN, "Page.navigate", json!({ "url": url }));
    }

    /// What the page said. The answer's second half: whether a person did something.
    fn from_page(&mut self, text: &str) -> (Out, bool) {
        let mut out = Out::default();
        // Nothing can be asked of a tab that isn't there yet, except how it's to be.
        let act = match read(text) {
            Some(Does::Size(size)) => {
                if size != self.asked.size {
                    self.asked.size = size;
                    if self.tab.is_some() {
                        self.sized(&mut out);
                    }
                }
                false
            }
            Some(Does::Show(shown)) => {
                if shown != self.shown {
                    self.shown = shown;
                    if self.tab.is_some() {
                        self.pictures(&mut out);
                    }
                }
                false
            }
            Some(Does::Go(path)) => {
                if self.tab.is_some() {
                    self.open(&mut out, &path);
                } else {
                    self.asked.path = path;
                }
                true
            }
            Some(Does::Drawn) => {
                if let Some(number) = self.undrawn.pop_front() {
                    self.call(
                        &mut out,
                        "Page.screencastFrameAck",
                        json!({ "sessionId": number }),
                    );
                }
                false
            }
            Some(Does::Call(method, params, act)) => {
                if self.tab.is_some() {
                    self.call(&mut out, method, params);
                }
                act
            }
            None => false,
        };
        (out, act)
    }

    /// What Chrome said, or that there can be no view.
    fn from_chrome(&mut self, text: &str) -> Result<Out, ()> {
        let mut out = Out::default();
        let Ok(v) = serde_json::from_str::<Value>(text) else {
            return Ok(out);
        };
        match v["id"].as_u64() {
            Some(TAB) => {
                self.frame = v["result"]["targetId"].as_str().ok_or(())?.to_string();
                self.call_as(
                    &mut out,
                    ATTACH,
                    "Target.attachToTarget",
                    json!({ "targetId": self.frame, "flatten": true }),
                );
                // A file the app offers would stay in the machine, where nobody would look for it.
                self.call(
                    &mut out,
                    "Browser.setDownloadBehavior",
                    json!({ "behavior": "deny" }),
                );
                self.call(
                    &mut out,
                    "Target.setDiscoverTargets",
                    json!({ "discover": true }),
                );
                return Ok(out);
            }
            Some(ATTACH) => {
                self.tab = Some(v["result"]["sessionId"].as_str().ok_or(())?.to_string());
                self.call(&mut out, "Page.enable", json!({}));
                self.call(
                    &mut out,
                    "Emulation.setEmulatedMedia",
                    scheme(self.asked.dark),
                );
                self.sized(&mut out);
                let path = self.asked.path.clone();
                self.open(&mut out, &path);
                return Ok(out);
            }
            _ => {}
        }
        let p = &v["params"];
        match v["method"].as_str() {
            Some("Page.screencastFrame") => {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(p["data"].as_str().unwrap_or(""))
                    .unwrap_or_default();
                self.undrawn.push_back(p["sessionId"].clone());
                out.page.push(Message::Binary(bytes.into()));
            }
            Some("Page.frameNavigated") if p["frame"]["parentId"].is_null() => {
                if !self.begun {
                    self.begun = true;
                    self.call(&mut out, "Page.resetNavigationHistory", json!({}));
                }
                // Chrome's own page about a failure, and what it was for.
                out.page
                    .push(told(&match p["frame"]["unreachableUrl"].as_str() {
                        Some(url) if place(self.asked.port, url).get("at").is_some() => {
                            json!({ "nothing": true })
                        }
                        Some(url) => place(self.asked.port, url),
                        None => place(self.asked.port, p["frame"]["url"].as_str().unwrap_or("")),
                    }));
            }
            Some("Page.navigatedWithinDocument") if p["frameId"] == self.frame.as_str() => {
                let url = p["url"].as_str().unwrap_or("");
                out.page.push(told(&place(self.asked.port, url)));
            }
            Some("Page.javascriptDialogOpening") => {
                // Until it's answered the app is stopped. Leaving a page is what the person asked for; a question
                // is answered no, since nobody was asked.
                let kind = p["type"].as_str().unwrap_or("");
                let yes = kind == "alert" || kind == "beforeunload";
                self.call(
                    &mut out,
                    "Page.handleJavaScriptDialog",
                    json!({ "accept": yes }),
                );
                if kind != "beforeunload" {
                    out.page.push(told(&json!({ "said": p["message"] })));
                }
            }
            // The view is one page: what the app would open in another tab opens here.
            Some("Page.windowOpen") => {
                let url = p["url"].as_str().unwrap_or("");
                if url.starts_with("http://") || url.starts_with("https://") {
                    self.call(&mut out, "Page.navigate", json!({ "url": url }));
                }
            }
            Some("Target.targetCreated")
                if p["targetInfo"]["type"] == "page"
                    && p["targetInfo"]["openerId"] == self.frame.as_str() =>
            {
                let id = p["targetInfo"]["targetId"].clone();
                self.call(&mut out, "Target.closeTarget", json!({ "targetId": id }));
            }
            Some("Inspector.targetCrashed") => return Err(()),
            _ => {}
        }
        Ok(out)
    }
}

fn told(v: &Value) -> Message {
    Message::Text(v.to_string().into())
}

/// Serve a view on `stream`, which the door has answered 101 on; `read` is what the door read of it past the
/// request's head. Returns when the page leaves or Chrome ends.
pub fn serve(door: &Arc<Door>, stream: TcpStream, read: Vec<u8>, asked: Asked) {
    crate::tunnel::runtime().block_on(run(door, stream, read, asked));
}

async fn run(door: &Arc<Door>, stream: TcpStream, read: Vec<u8>, asked: Asked) {
    if stream.set_nonblocking(true).is_err() {
        return;
    }
    let Ok(tcp) = tokio::net::TcpStream::from_std(stream) else {
        return;
    };
    let _ = tcp.set_nodelay(true);
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FROM_PAGE))
        .max_frame_size(Some(MAX_FROM_PAGE));
    let page = tokio_tungstenite::WebSocketStream::from_partially_read(
        tcp,
        read,
        Role::Server,
        Some(config),
    )
    .await;
    let (mut to_page, mut from_page) = page.split();
    let why = match std::env::var(BROWSER_ENV) {
        _ if crate::ports::is_githosts(asked.port) => Some("githosts"),
        Err(_) => Some("no-browser"),
        Ok(browser) => {
            // What's to go to the page waits here while a slow line takes a picture, so what the person does isn't
            // held up behind it. Chrome keeps it short: it sends no more until those are drawn.
            let (tell, mut telling) = tokio::sync::mpsc::unbounded_channel::<Message>();
            let writing = async {
                while let Some(m) = telling.recv().await {
                    if to_page.send(m).await.is_err() {
                        break;
                    }
                }
            };
            tokio::select! {
                () = writing => None,
                why = look(door, &browser, &mut from_page, &tell, View::new(asked)) => why,
            }
        }
    };
    if let Some(why) = why {
        let _ = to_page.send(told(&json!({ "ended": why }))).await;
    }
    let _ = to_page.close().await;
}

/// Carry both ways until either end leaves: why there's no view, or nothing when it was the page that left.
async fn look<P>(
    door: &Arc<Door>,
    browser: &str,
    from_page: &mut P,
    tell: &tokio::sync::mpsc::UnboundedSender<Message>,
    mut view: View,
) -> Option<&'static str>
where
    P: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    const FAILED: Option<&str> = Some("failed");
    let mut starting = Box::pin(tokio::time::timeout(
        START,
        tokio_tungstenite::connect_async(browser),
    ));
    // The page may leave, or change its size, while Chrome starts.
    let chrome = loop {
        tokio::select! {
            started = &mut starting => match started {
                Ok(Ok((chrome, _))) => break chrome,
                _ => return FAILED,
            },
            m = from_page.next() => match m {
                Some(Ok(Message::Text(t))) => {
                    view.from_page(&t);
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return None,
                Some(Ok(_)) => {}
            },
        }
    };
    let (mut to_chrome, mut from_chrome) = chrome.split();
    let mut out = view.start();
    loop {
        for call in out.chrome.drain(..) {
            if to_chrome.send(told(&call)).await.is_err() {
                return FAILED;
            }
        }
        for m in out.page.drain(..) {
            if tell.send(m).is_err() {
                return None;
            }
        }
        out = tokio::select! {
            m = from_chrome.next() => match m {
                Some(Ok(Message::Text(t))) => match view.from_chrome(&t) {
                    Ok(out) => out,
                    Err(()) => return FAILED,
                },
                Some(Ok(Message::Close(_)) | Err(_)) | None => return FAILED,
                Some(Ok(_)) => Out::default(),
            },
            m = from_page.next() => match m {
                Some(Ok(Message::Text(t))) => {
                    let (out, act) = view.from_page(&t);
                    if act {
                        door.note(Use::Act);
                    }
                    out
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return None,
                Some(Ok(_)) => Out::default(),
            },
        };
    }
}
