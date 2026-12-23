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
//!   message box, which is answered at once so the app goes on;
//!   `{"asks":{kind,words,with}}`, a question of the app's (`confirm` or `prompt`), which waits for `answer`; `{"ended":why}`, there's no view: `no-browser`,
//!   this image has no Chrome, `githosts`, the port is githost's own, `elsewhere`, newer views took its place, or
//!   `failed`.
//!   `{"now":ms}`, this machine's clock, now and then; `{"late":n}`, what the person did came too late and wasn't
//!   done, nor is anything after it until the page says `{"heard":n}`; `{"types":bool}`, after a press, whether
//!   what's typed goes into something; `{"copied":words}`.
//! - Text frames from the page: `{"drawn":true}` for each picture; `{"size":[width,height,scale]}`; `{"show":bool}`,
//!   whether anybody can see it; `{"dark":bool}`; `{"go":"/path"}`; `{"reload":true}`; `{"back":true}`; `{"copy":true}`;
//!   `{"answer":{yes,words}}`;
//!   `{"mouse":{do,x,y,button,buttons,clicks,mods}}`, `do` being `down`, `up` or `move`;
//!   `{"wheel":{x,y,dx,dy,mods}}`; `{"key":{down,key,code,number,text,mods}}`; `{"text":words}`. Places are in the
//!   app's own pixels, and `mods` is DevTools' sum: 1 Alt, 2 Control, 4 Meta, 8 Shift. What a person does carries
//!   `at`: the last `now` the page was told, and how long ago that was by its own count, added.
//!
//! **What's late isn't done.** A connection that stalls, or a machine that slept, delivers everything at once when
//! it's back, and a press on "Delete" meant for a page two minutes gone is worse than one that's lost. So each thing
//! a person does says when, by this machine's clock, and an old one is refused with all that follows it until the page
//! has heard, so what was typed goes in whole or stops at one place. Letting go of a key or a button is always done.

use std::collections::VecDeque;
use std::net::TcpStream;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::oneshot;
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
/// The most views at once, a Chrome each: another ends the oldest. A person has one in front of them, and perhaps
/// one on their phone, and the smallest machine's memory is their app's and their agents' first.
const MOST: usize = 2;
/// How often the page is asked whether it's there, and how long it may go without a word: a connection can be lost
/// without closing, and its Chrome would stay.
const PING: Duration = Duration::from_secs(20);
/// How often a port nothing answers on is tried, while its person looks.
const AGAIN: Duration = Duration::from_secs(1);
const SILENT: Duration = Duration::from_secs(70);
/// How old something a person did may be and still be done.
const FRESH_MS: i64 = 5_000;
/// The ids of the calls whose answers are read.
const TAB: u64 = 1;
const ATTACH: u64 = 2;
const OPEN: u64 = 3;
const TYPES: u64 = 4;
const COPY: u64 = 5;
/// What's selected in the app, as its own Copy would take it: never what's in a password's field.
const SELECTED: &str = "(() => { const e = document.activeElement; \
    if (e && e.type === 'password') return ''; \
    if (e && typeof e.selectionStart === 'number') return e.value.slice(e.selectionStart, e.selectionEnd); \
    return String(getSelection()); })()";
/// Whether what's typed goes into something: the focused element takes words. Inside a frame of another site's it
/// can't be told, and then it's yes.
const TAKES_WORDS: &str = "(() => { let e = document.activeElement; \
    while (e && e.shadowRoot && e.shadowRoot.activeElement) e = e.shadowRoot.activeElement; \
    if (!e) return false; if (e.tagName === 'IFRAME' || e.isContentEditable || e.tagName === 'TEXTAREA') return true; \
    return e.tagName === 'INPUT' && !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/.test(e.type); })()";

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

impl Size {
    /// The surface it's drawn on.
    fn pixels(self) -> (u32, u32) {
        let on = |side: u32| (f64::from(side) * self.scale).round() as u32;
        (on(self.width), on(self.height))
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
    Dark(bool),
    /// The person asked for what's selected.
    Copy,
    /// The page heard of this refusal.
    Heard(u64),
    /// Something a person did, as a call to Chrome, and when.
    Act(&'static str, Value, Option<i64>),
    /// A move, or letting go of something: done however late, and nothing by itself.
    Follow(&'static str, Value),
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
    let at = v["at"].as_i64();
    let (what, v) = v.as_object()?.iter().find(|(what, _)| *what != "at")?;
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
        "dark" => Does::Dark(v.as_bool()?),
        "copy" => Does::Copy,
        "answer" => Does::Act(
            "Page.handleJavaScriptDialog",
            json!({ "accept": v["yes"].as_bool()?, "promptText": v["words"].as_str().unwrap_or("") }),
            at,
        ),
        "heard" => Does::Heard(v.as_u64()?),
        "go" => Does::Go(v.as_str()?.to_string()),
        "reload" => Does::Act("Page.reload", json!({}), at),
        "back" => Does::Act(
            "Runtime.evaluate",
            json!({ "expression": "history.back()" }),
            at,
        ),
        "mouse" => {
            let kind = match v["do"].as_str()? {
                "down" => "mousePressed",
                "up" => "mouseReleased",
                "move" => "mouseMoved",
                _ => return None,
            };
            let call = json!({
                "type": kind, "x": number("x"), "y": number("y"), "button": button(&v["button"]),
                "buttons": count("buttons"), "clickCount": count("clicks"), "modifiers": count("mods"),
            });
            if kind == "mousePressed" {
                Does::Act("Input.dispatchMouseEvent", call, at)
            } else {
                Does::Follow("Input.dispatchMouseEvent", call)
            }
        }
        "wheel" => Does::Act(
            "Input.dispatchMouseEvent",
            json!({
                "type": "mouseWheel", "x": number("x"), "y": number("y"),
                "deltaX": number("dx"), "deltaY": number("dy"), "modifiers": count("mods"),
            }),
            at,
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
            if kind == "keyUp" {
                Does::Follow("Input.dispatchKeyEvent", call)
            } else {
                Does::Act("Input.dispatchKeyEvent", call, at)
            }
        }
        "text" => Does::Act("Input.insertText", json!({ "text": v.as_str()? }), at),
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
    /// Nothing answered on the port when it was last opened.
    nothing: bool,
    /// The refusal the page hasn't said it heard, and how many there have been.
    refusing: Option<u64>,
    refusals: u64,
}

/// This machine's clock, as the page is told it.
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

impl View {
    fn new(asked: Asked) -> Self {
        Self {
            asked,
            tab: None,
            frame: String::new(),
            calls: COPY,
            nothing: false,
            refusing: None,
            refusals: 0,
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

    /// The tab at its size, and its pictures begun. Chrome's pictures have a pixel for each of the app's, whatever
    /// the screen's scale, and words are blurred on a sharp screen. So the tab gets a surface as large as the screen's
    /// own pixels, and the app, told its own size, is drawn over the whole of it.
    fn sized(&mut self, out: &mut Out) {
        let Size {
            width,
            height,
            scale,
        } = self.asked.size;
        let (wide, high) = self.asked.size.pixels();
        self.call(
            out,
            "Emulation.setVisibleSize",
            json!({ "width": wide, "height": high }),
        );
        self.call(
            out,
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": width, "height": height, "deviceScaleFactor": scale, "scale": scale,
                "dontSetVisibleSize": true, "mobile": false,
            }),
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
        let (wide, high) = self.asked.size.pixels();
        self.call(
            out,
            "Page.startScreencast",
            json!({ "format": "jpeg", "quality": QUALITY, "maxWidth": wide, "maxHeight": high }),
        );
    }

    /// Ask the app's page something, answered under `id`.
    fn ask(&self, out: &mut Out, id: u64, what: &str) {
        if self.tab.is_some() {
            let what = json!({ "expression": what, "returnByValue": true });
            self.call_as(out, id, "Runtime.evaluate", what);
        }
    }

    /// Something done in the app. The page speaks in the app's pixels, and Chrome in the surface's.
    fn act(&mut self, out: &mut Out, method: &str, mut params: Value) {
        if self.tab.is_none() {
            return;
        }
        for place in ["x", "y"] {
            if let Some(v) = params[place].as_f64() {
                params[place] = json!(v * self.asked.size.scale);
            }
        }
        self.call(out, method, params);
    }

    fn open(&mut self, out: &mut Out, path: &str) {
        let url = address(self.asked.port, path);
        self.call_as(out, OPEN, "Page.navigate", json!({ "url": url }));
    }

    /// What the page said. The answer's second half: whether a person did something.
    fn page_says(&mut self, text: &str) -> (Out, bool) {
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
            Some(Does::Dark(dark)) => {
                self.asked.dark = dark;
                if self.tab.is_some() {
                    self.call(&mut out, "Emulation.setEmulatedMedia", scheme(dark));
                }
                false
            }
            Some(Does::Copy) => {
                self.ask(&mut out, COPY, SELECTED);
                true
            }
            Some(Does::Heard(n)) => {
                if self.refusing == Some(n) {
                    self.refusing = None;
                }
                false
            }
            Some(Does::Act(method, params, at)) => {
                if self.refusing.is_none() && at.is_none_or(|at| now() - at > FRESH_MS) {
                    self.refusals += 1;
                    self.refusing = Some(self.refusals);
                    out.page.push(told(&json!({ "late": self.refusals })));
                }
                let done = self.refusing.is_none();
                if done {
                    self.act(&mut out, method, params);
                }
                done
            }
            Some(Does::Follow(method, params)) => {
                let up = params["type"] == "mouseReleased";
                self.act(&mut out, method, params);
                if up {
                    self.ask(&mut out, TYPES, TAKES_WORDS);
                }
                false
            }
            None => false,
        };
        (out, act)
    }

    /// What Chrome said, or that there can be no view.
    fn chrome_says(&mut self, text: &str) -> Result<Out, ()> {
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
            Some(TYPES) => {
                let types = v["result"]["result"]["value"].as_bool().unwrap_or(false);
                out.page.push(told(&json!({ "types": types })));
                return Ok(out);
            }
            Some(COPY) => {
                let words = v["result"]["result"]["value"].as_str().unwrap_or("");
                out.page.push(told(&json!({ "copied": words })));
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
                let failed = p["frame"]["unreachableUrl"].as_str();
                let at = place(
                    self.asked.port,
                    failed.or(p["frame"]["url"].as_str()).unwrap_or(""),
                );
                self.nothing = failed.is_some() && at.get("at").is_some();
                if let Some(path) = at["at"].as_str() {
                    self.asked.path = path.to_string();
                }
                out.page.push(told(&if self.nothing {
                    json!({ "nothing": true })
                } else {
                    at
                }));
            }
            Some("Page.navigatedWithinDocument") if p["frameId"] == self.frame.as_str() => {
                let url = p["url"].as_str().unwrap_or("");
                out.page.push(told(&place(self.asked.port, url)));
            }
            Some("Page.javascriptDialogOpening") => {
                // Until it's answered the app is stopped. A question waits for the person; what only tells them
                // something needn't, and leaving a page is what they asked for.
                let kind = p["type"].as_str().unwrap_or("");
                if kind == "confirm" || kind == "prompt" {
                    out.page.push(told(&json!({ "asks": {
                        "kind": kind, "words": p["message"], "with": p["defaultPrompt"],
                    } })));
                } else {
                    let yes = json!({ "accept": true });
                    self.call(&mut out, "Page.handleJavaScriptDialog", yes);
                    if kind == "alert" {
                        out.page.push(told(&json!({ "said": p["message"] })));
                    }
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

/// The views open now, oldest first, and how each is told that it's over.
static OPEN_VIEWS: Mutex<VecDeque<(u64, oneshot::Sender<()>)>> = Mutex::new(VecDeque::new());

/// A view's place among those open, given up when it's dropped.
struct Place(u64);

impl Place {
    fn take() -> (Self, oneshot::Receiver<()>) {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let (end, ended) = oneshot::channel();
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let mut open = OPEN_VIEWS.lock().unwrap_or_else(|e| e.into_inner());
        while open.len() >= MOST {
            if let Some((_, oldest)) = open.pop_front() {
                let _ = oldest.send(());
            }
        }
        open.push_back((id, end));
        (Self(id), ended)
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut open = OPEN_VIEWS.lock().unwrap_or_else(|e| e.into_inner());
        open.retain(|(id, _)| *id != self.0);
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
            let (_place, newer) = Place::take();
            tokio::select! {
                () = writing => None,
                _ = newer => Some("elsewhere"),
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
                    view.page_says(&t);
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return None,
                Some(Ok(_)) => {}
            },
        }
    };
    let (mut to_chrome, mut from_chrome) = chrome.split();
    let mut out = view.start();
    let mut ping = tokio::time::interval(PING);
    let mut again = tokio::time::interval(AGAIN);
    let mut heard = Instant::now();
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
                Some(Ok(Message::Text(t))) => match view.chrome_says(&t) {
                    Ok(out) => out,
                    Err(()) => return FAILED,
                },
                Some(Ok(Message::Close(_)) | Err(_)) | None => return FAILED,
                Some(Ok(_)) => Out::default(),
            },
            // A server that stopped is mostly being started again: the app shows as soon as it answers.
            _ = again.tick(), if view.nothing && view.shown => {
                let mut out = Out::default();
                if tokio::net::TcpStream::connect(("localhost", view.asked.port)).await.is_ok() {
                    view.nothing = false;
                    let path = view.asked.path.clone();
                    view.open(&mut out, &path);
                }
                out
            }
            _ = ping.tick() => {
                if heard.elapsed() > SILENT {
                    return None;
                }
                Out {
                    page: vec![Message::Ping(Vec::new().into()), told(&json!({ "now": now() }))],
                    ..Out::default()
                }
            }
            m = from_page.next() => match m {
                Some(Ok(Message::Text(t))) => {
                    heard = Instant::now();
                    let (out, act) = view.page_says(&t);
                    if act {
                        door.note(Use::Act);
                    }
                    out
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return None,
                // A pong, most often.
                Some(Ok(_)) => {
                    heard = Instant::now();
                    Out::default()
                }
            },
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view() -> View {
        let mut v = View::new(Asked {
            port: 3000,
            path: "/".into(),
            size: Size::new(700.0, 600.0, 2.0),
            dark: false,
        });
        v.chrome_says(r#"{"id":1,"result":{"targetId":"T"}}"#)
            .unwrap();
        v.chrome_says(r#"{"id":2,"result":{"sessionId":"S"}}"#)
            .unwrap();
        v
    }

    fn said(out: &Out) -> Vec<Value> {
        out.page
            .iter()
            .filter_map(|m| serde_json::from_str(m.to_text().ok()?).ok())
            .collect()
    }

    fn methods(out: &Out) -> Vec<&str> {
        out.chrome
            .iter()
            .filter_map(|c| c["method"].as_str())
            .collect()
    }

    /// A key typed `ago` ms before now.
    fn key(k: &str, ago: i64) -> String {
        json!({ "key": { "down": true, "key": k, "text": k }, "at": now() - ago }).to_string()
    }

    #[test]
    fn a_page_names_only_the_app_and_is_told_where_it_is() {
        assert_eq!(address(3000, "/a?b#c"), "http://localhost:3000/a?b#c");
        // After the port and a slash, nothing names another host.
        assert_eq!(
            address(3000, "//elsewhere.test/x"),
            "http://localhost:3000//elsewhere.test/x"
        );
        for path in [
            "@elsewhere.test/",
            "elsewhere.test",
            ".elsewhere.test/",
            "0/",
            "",
        ] {
            assert_eq!(address(3000, path), "http://localhost:3000/");
        }
        assert_eq!(
            place(3000, "http://localhost:3000/a?b"),
            json!({ "at": "/a?b" })
        );
        assert_eq!(place(3000, "http://127.0.0.1:3000"), json!({ "at": "/" }));
        for url in ["http://localhost:30001/", "https://elsewhere.test/"] {
            assert_eq!(place(3000, url), json!({ "away": url }));
        }
    }

    #[test]
    fn what_a_person_does_is_use_and_a_picture_never_is() {
        let mut v = view();
        let picture = r#"{"method":"Page.screencastFrame","params":{"data":"/9j/","sessionId":7}}"#;
        assert_eq!(v.chrome_says(picture).unwrap().page.len(), 1);
        let (out, act) = v.page_says(r#"{"drawn":true}"#);
        assert!(!act);
        assert_eq!(out.chrome[0]["params"]["sessionId"], 7);
        // Nothing is left to say was drawn.
        assert!(v.page_says(r#"{"drawn":true}"#).0.chrome.is_empty());
        for quiet in [
            r#"{"size":[390,700,2]}"#,
            r#"{"show":false}"#,
            r#"{"dark":true}"#,
            r#"{"mouse":{"do":"move","x":1,"y":1}}"#,
            r#"{"mouse":{"do":"up","x":1,"y":1}}"#,
            r#"{"nonsense":1}"#,
            "not json",
        ] {
            assert!(!v.page_says(quiet).1, "{quiet}");
        }
        assert!(v.page_says(&key("a", 0)).1);
        assert!(v.page_says(r#"{"go":"/two"}"#).1);
    }

    #[test]
    fn a_press_lands_where_the_person_saw_it() {
        let mut v = view();
        let press = json!({ "mouse": { "do": "down", "x": 10, "y": 20.5, "button": "left", "clicks": 1 }, "at": now() });
        let (out, _) = v.page_says(&press.to_string());
        assert_eq!(out.chrome[0]["params"]["x"], 20.0);
        assert_eq!(out.chrome[0]["params"]["y"], 41.0);
        assert_eq!(out.chrome[0]["sessionId"], "S");
    }

    #[test]
    fn whats_late_isnt_done_nor_anything_after_it_until_the_page_has_heard() {
        let mut v = view();
        assert_eq!(
            methods(&v.page_says(&key("a", 0)).0),
            ["Input.dispatchKeyEvent"]
        );
        let (out, act) = v.page_says(&key("b", FRESH_MS + 1000));
        assert!(out.chrome.is_empty() && !act);
        assert_eq!(said(&out), [json!({ "late": 1 })]);
        // Fresh again, but typed before the page heard: it would go in without what was before it.
        let (out, act) = v.page_says(&key("c", 0));
        assert!(out.chrome.is_empty() && said(&out).is_empty() && !act);
        // A button held down is let go all the same.
        let up = r#"{"mouse":{"do":"up","x":1,"y":1,"button":"left"}}"#;
        assert_eq!(
            methods(&v.page_says(up).0),
            ["Input.dispatchMouseEvent", "Runtime.evaluate"]
        );
        // Only that refusal's own answer ends it.
        v.page_says(r#"{"heard":0}"#);
        assert!(v.page_says(&key("d", 0)).0.chrome.is_empty());
        v.page_says(r#"{"heard":1}"#);
        assert_eq!(
            methods(&v.page_says(&key("e", 0)).0),
            ["Input.dispatchKeyEvent"]
        );
        // One that doesn't say when is late too.
        assert_eq!(
            said(&v.page_says(r#"{"text":"x"}"#).0),
            [json!({ "late": 2 })]
        );
    }

    #[test]
    fn an_app_that_tells_goes_on_and_one_that_asks_waits_for_the_person() {
        let mut v = view();
        let mut opens = |kind: &str| {
            let asks = json!({ "method": "Page.javascriptDialogOpening", "params": { "type": kind, "message": "m" } });
            v.chrome_says(&asks.to_string()).unwrap()
        };
        let out = opens("alert");
        assert_eq!(out.chrome[0]["params"]["accept"], true);
        assert_eq!(said(&out), [json!({ "said": "m" })]);
        assert_eq!(opens("beforeunload").chrome[0]["params"]["accept"], true);
        let out = opens("confirm");
        assert!(out.chrome.is_empty());
        assert_eq!(said(&out)[0]["asks"]["kind"], "confirm");
        let yes = json!({ "answer": { "yes": true }, "at": now() }).to_string();
        assert_eq!(v.page_says(&yes).0.chrome[0]["params"]["accept"], true);
    }

    #[test]
    fn nobody_answering_on_the_port_is_said() {
        let mut v = view();
        let went = |url: &str, failed: Option<&str>| {
            json!({ "method": "Page.frameNavigated", "params": { "frame": { "url": url, "unreachableUrl": failed } } })
                .to_string()
        };
        let out = v
            .chrome_says(&went(
                "chrome-error://chromewebdata/",
                Some("http://localhost:3000/"),
            ))
            .unwrap();
        assert_eq!(said(&out), [json!({ "nothing": true })]);
        let out = v
            .chrome_says(&went("http://localhost:3000/", None))
            .unwrap();
        assert_eq!(said(&out), [json!({ "at": "/" })]);
    }

    #[test]
    fn a_third_view_ends_the_oldest() {
        let (_a, mut first) = Place::take();
        let (b, mut second) = Place::take();
        let (_c, _third) = Place::take();
        assert!(first.try_recv().is_ok());
        assert!(second.try_recv().is_err());
        drop(b);
        let (_d, _) = Place::take();
        assert_eq!(OPEN_VIEWS.lock().unwrap().len(), 2);
    }
}
