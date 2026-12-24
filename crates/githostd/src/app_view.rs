//! The machine door's `/view`: an app that runs in the machine, seen from githost's page without an address of
//! its own (program#489). The image's own Chrome (browsers/browsers.ts) opens `http://localhost:<port>` in here,
//! as its person's browser would on their own computer, and what it draws goes to the page as pictures. What the
//! person does on the picture comes back and is done in that Chrome.
//!
//! A view has a Chrome of its own, started for it, and the page names its view with an id it makes up. When a
//! connection is lost the Chrome stays a few minutes for the page to join again, since a phone lets go of one each time
//! it's locked, and whoever had signed in to their app or half filled a form would lose that. Closed on purpose it ends
//! at once, so a machine nobody is looking at soon runs none. Chrome sends a picture only when something in the page changed, and the next one only once the page has
//! drawn those before (`drawn`), so a slow line gets fewer pictures and never old ones.
//!
//! Only what a person does in the view is use of the machine. A picture isn't: an app with a clock in it would keep
//! the machine up for as long as a tab was open.
//!
//! - Binary frames to the page: a picture each, a JPEG of the whole view.
//! - Text frames to the page: `{"at":"/path"}`, where the app is now, with `"away":"https://…"` in its place when a
//!   link led to another site; `{"nothing":true}`, nothing answers on the port, which is
//!   tried again by itself; `{"said":text}`, the app put up a
//!   message box, which is answered at once so the app goes on;
//!   `{"asks":{kind,words,with}}`, a question of the app's (`confirm` or `prompt`), which waits for `answer`; `{"ended":why}`, there's no view: `no-browser`,
//!   this image has no Chrome, `githosts`, the port is githost's own, `elsewhere`, newer views took its place, or
//!   `failed`.
//!   `{"now":ms}`, this machine's clock, now and then, which the page answers
//!   `{"here":true}`: a WebSocket's own ping is answered on the way and says nothing of the page. `{"late":n,"what":kind,"now":ms}`,
//!   what the person did came too late and wasn't
//!   done, nor is anything after it until the page says `{"heard":n}` (`kind` is `press`, `typed`, `scroll`, or empty for
//!   the rest); `{"types":bool}`, after a press, whether
//!   what's typed goes into something; `{"copied":words}`;
//!   `{"odd":true}`, something takes the port's connections, but no page comes of it; `{"kept":name}`, a download, which
//!   isn't made.
//! - Text frames from the page: `{"bye":true}`, the person closed it; `{"drawn":true}` for each picture; `{"size":[width,height,scale]}`; `{"show":bool}`,
//!   whether anybody can see it; `{"dark":bool}`; `{"go":"/path"}`; `{"reload":true}`; `{"back":true}`; `{"copy":true}`;
//!   `{"answer":{yes,words}}`;
//!   `{"mouse":{do,x,y,button,buttons,clicks,mods}}`, `do` being `down`, `up` or `move`;
//!   `{"wheel":{x,y,dx,dy,mods}}`; `{"key":{down,key,code,number,text,mods}}`; `{"text":words}`. Places are in the
//!   app's own pixels, and `mods` is DevTools' sum: 1 Alt, 2 Control, 4 Meta, 8 Shift. What a person does carries
//!   `at`: a `now` the page was told, and how long ago that was by its own count, added.
//!
//! **What's late isn't done.** A connection that stalls, or a machine that slept, delivers everything at once when
//! it's back, and a press on "Delete" meant for a page two minutes gone is worse than one that's lost. So each thing
//! a person does says when, by this machine's clock, and an old one is refused with all that follows it until the page
//! has heard, so what was typed goes in whole or stops at one place. Letting go of a key or a button is always done.

use std::collections::VecDeque;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};

use crate::machine_door::{Door, Use};
use crate::terminals::clock;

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
/// How long a Chrome waits for its page to join again.
const KEPT: Duration = Duration::from_secs(180);
/// The longest between two tellings of the time. The first come quickly, one after another: behind a picture on a slow
/// line one arrives old, and the page goes by the best it's had.
const TELL: Duration = Duration::from_secs(20);
/// How often a port nothing answers on is tried, while its person looks.
const AGAIN: Duration = Duration::from_secs(1);
/// How long a page may say nothing, when it answers each telling: a connection can be lost without closing.
const SILENT: Duration = Duration::from_secs(70);
/// How many times something that takes connections is tried for a page before that's said.
const TRIES: u8 = 3;
/// How long the last words to a page have to go: it may have gone itself.
const LAST: Duration = Duration::from_secs(5);
/// How old something a person did may be and still be done.
const FRESH_MS: u64 = 5_000;
/// The ids of the calls whose answers are read.
const TAB: u64 = 1;
const ATTACH: u64 = 2;
const OPEN: u64 = 3;
const TYPES: u64 = 4;
const COPY: u64 = 5;
const TELLS: u64 = 6;
/// A caret that blinks changes the picture twice a second, which costs its viewer's connection and reads as the app
/// changing. It stands still instead.
const STILL_CARET: &str = "{ const s = new CSSStyleSheet(); \
    s.replaceSync('*{caret-animation:manual}'); document.adoptedStyleSheets.push(s); }";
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
#[derive(Clone)]
pub struct Asked {
    /// The page's own name for this view.
    pub view: String,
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
    Copy(Option<u64>),
    /// The page heard of this refusal.
    Heard(u64),
    /// Something a person did, as a call to Chrome, and when.
    Act(&'static str, Value, Option<u64>),
    /// A move, or letting go of something: done however late, and nothing by itself.
    Follow(&'static str, Value),
    Go(String, Option<u64>),
    Bye,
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
    let at = v["at"].as_u64();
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
        "copy" => Does::Copy(at),
        "bye" => Does::Bye,
        "answer" => Does::Act(
            "Page.handleJavaScriptDialog",
            json!({ "accept": v["yes"].as_bool()?, "promptText": v["words"].as_str().unwrap_or("") }),
            at,
        ),
        "heard" => Does::Heard(v.as_u64()?),
        "go" => Does::Go(v.as_str()?.to_string(), at),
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
    /// How many times since then something took a connection there, and no page came.
    tries: u8,
    /// Where its page was last told the app is: `{at}` or `{away}`.
    place: Value,
    /// A question of the app's that waits for its person.
    asking: Option<Value>,
    /// The person closed it.
    over: bool,
    /// The refusal the page hasn't said it heard, and how many there have been.
    refusing: Option<u64>,
    refusals: u64,
}

impl View {
    fn new(asked: Asked) -> Self {
        Self {
            asked,
            tab: None,
            frame: String::new(),
            calls: TELLS,
            nothing: false,
            tries: 0,
            place: json!({ "at": "/" }),
            asking: None,
            over: false,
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

    /// A page is here for it, the first or the same one again: it's told where the app is, and drawn for anew.
    fn joined(&mut self, asked: Asked) -> Out {
        let mut out = Out::default();
        (self.asked.size, self.asked.dark) = (asked.size, asked.dark);
        self.shown = true;
        self.refusing = None;
        if self.tab.is_some() {
            self.call(&mut out, "Emulation.setEmulatedMedia", scheme(asked.dark));
            self.sized(&mut out);
            out.page.push(told(&if self.nothing {
                json!({ "nothing": true })
            } else {
                self.place.clone()
            }));
            out.page.extend(self.asking.as_ref().map(told));
        }
        out
    }

    /// Nobody is here for it for now.
    fn left(&mut self) -> Out {
        let mut out = Out::default();
        self.shown = false;
        if self.tab.is_some() {
            self.pictures(&mut out);
        }
        out
    }

    /// Whether what a person did `at` is done: not while there's no app yet, nor when it's late.
    fn may(&mut self, out: &mut Out, what: &str, at: Option<u64>, now: u64) -> bool {
        if self.tab.is_none() {
            return false;
        }
        if self.refusing.is_none() && at.is_none_or(|at| now.saturating_sub(at) > FRESH_MS) {
            self.refusals += 1;
            self.refusing = Some(self.refusals);
            out.page.push(told(
                &json!({ "late": self.refusals, "what": what, "now": now }),
            ));
        }
        self.refusing.is_none()
    }

    /// What the page said. The answer's second half: whether a person did something.
    fn page_says(&mut self, text: &str, now: u64) -> (Out, bool) {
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
            Some(Does::Go(path, at)) => {
                let may = self.may(&mut out, "", at, now);
                if may {
                    self.tries = 0;
                    self.open(&mut out, &path);
                }
                may
            }
            Some(Does::Bye) => {
                self.over = true;
                false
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
            Some(Does::Copy(at)) => {
                let may = self.may(&mut out, "", at, now);
                if may {
                    self.ask(&mut out, COPY, SELECTED);
                }
                may
            }
            Some(Does::Heard(n)) => {
                if self.refusing == Some(n) {
                    self.refusing = None;
                }
                false
            }
            Some(Does::Act(method, params, at)) => {
                let may = self.may(&mut out, kind(method, &params), at, now);
                if may {
                    if method == "Page.handleJavaScriptDialog" {
                        self.asking = None;
                    }
                    self.act(&mut out, method, params);
                }
                may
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
                    json!({ "behavior": "deny", "eventsEnabled": true }),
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
                self.call_as(&mut out, TELLS, "Page.enable", json!({}));
                self.call(
                    &mut out,
                    "Page.addScriptToEvaluateOnNewDocument",
                    json!({ "source": STILL_CARET }),
                );
                self.call(
                    &mut out,
                    "Emulation.setEmulatedMedia",
                    scheme(self.asked.dark),
                );
                self.sized(&mut out);
                return Ok(out);
            }
            // Opened before Chrome tells of its pages, it can be there without a word of where.
            Some(TELLS) => {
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
                let here = at["at"].as_str().map(str::to_string);
                self.asking = None;
                self.nothing = failed.is_some() && here.is_some();
                if let Some(path) = here {
                    self.asked.path = path;
                }
                out.page.push(told(&if self.nothing && self.tries >= TRIES {
                    self.nothing = false;
                    json!({ "odd": true })
                } else if self.nothing {
                    json!({ "nothing": true })
                } else {
                    self.tries = 0;
                    self.place = at.clone();
                    at
                }));
            }
            Some("Page.navigatedWithinDocument") if p["frameId"] == self.frame.as_str() => {
                let url = p["url"].as_str().unwrap_or("");
                self.place = place(self.asked.port, url);
                out.page.push(told(&self.place));
            }
            Some("Page.javascriptDialogOpening") => {
                // Until it's answered the app is stopped. A question waits for the person; what only tells them
                // something needn't, and leaving a page is what they asked for.
                let kind = p["type"].as_str().unwrap_or("");
                if kind == "confirm" || kind == "prompt" {
                    let asks = json!({ "asks": {
                        "kind": kind, "words": p["message"], "with": p["defaultPrompt"],
                    } });
                    out.page.push(told(&asks));
                    self.asking = Some(asks);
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
            Some("Browser.downloadWillBegin") => {
                out.page
                    .push(told(&json!({ "kept": p["suggestedFilename"] })));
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

/// A page's end of a view: what's to be told it, and what it says, until it's gone.
struct Page {
    asked: Asked,
    /// What's to go waits here while a slow line takes a picture, so what the person does isn't held up behind it.
    /// Chrome keeps it short: it sends no more until those are drawn.
    tell: mpsc::UnboundedSender<Message>,
    says: mpsc::UnboundedReceiver<String>,
}

/// A view whose Chrome runs, by the page's own name for it.
struct Open {
    view: String,
    /// Where its page comes back to.
    join: mpsc::UnboundedSender<Page>,
    /// Whether a page is there now.
    here: Arc<AtomicBool>,
}

/// The views whose Chrome runs, oldest first.
static VIEWS: Mutex<Vec<Open>> = Mutex::new(Vec::new());

/// Give `page` its view: the one it had, or a new one, whose way in for the page is answered to be served. A new one
/// past `MOST` ends one nobody is at, else the oldest: dropped from the list, it hears so and stops.
fn enter(page: Page) -> Option<(mpsc::UnboundedReceiver<Page>, Arc<AtomicBool>)> {
    let mut views = VIEWS.lock().unwrap_or_else(|e| e.into_inner());
    let page = match views.iter().find(|v| v.view == page.asked.view) {
        Some(had) => match had.join.send(page) {
            Ok(()) => return None,
            // It ended this moment.
            Err(mpsc::error::SendError(page)) => page,
        },
        None => page,
    };
    views.retain(|v| !v.join.is_closed());
    while views.len() >= MOST {
        let away = views.iter().position(|v| !v.here.load(Ordering::Relaxed));
        views.remove(away.unwrap_or(0));
    }
    let (join, joins) = mpsc::unbounded_channel();
    let here = Arc::new(AtomicBool::new(true));
    let view = page.asked.view.clone();
    let _ = join.send(page);
    views.push(Open {
        view,
        join,
        here: here.clone(),
    });
    Some((joins, here))
}

/// Serve a page its view on `stream`, which the door has answered 101 on; `read` is what the door read of it past the
/// request's head. Returns when the page leaves or the view ends.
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
    let (tell, mut telling) = mpsc::unbounded_channel::<Message>();
    let (say, says) = mpsc::unbounded_channel::<String>();
    let ended = |why: &str| told(&json!({ "ended": why }));
    match std::env::var(BROWSER_ENV) {
        _ if crate::ports::is_githosts(asked.port) => drop(tell.send(ended("githosts"))),
        Err(_) => drop(tell.send(ended("no-browser"))),
        Ok(browser) => {
            let page = Page { asked, tell, says };
            if let Some((joins, here)) = enter(page) {
                tokio::spawn(keep(door.clone(), browser, joins, here));
            }
        }
    }
    // Until the view has no more to tell it, for good or for another page of its own.
    let writing = async {
        while let Some(m) = telling.recv().await {
            if to_page.send(m).await.is_err() {
                return;
            }
        }
    };
    let reading = async {
        let mut heard = Instant::now();
        while let Ok(Some(Ok(m))) =
            tokio::time::timeout(SILENT.saturating_sub(heard.elapsed()), from_page.next()).await
        {
            match m {
                Message::Text(t) => {
                    heard = Instant::now();
                    if say.send(t.to_string()).is_err() {
                        // The view is over: what it said last goes yet.
                        std::future::pending::<()>().await;
                    }
                }
                Message::Close(_) => return,
                _ => {}
            }
        }
    };
    tokio::select! {
        () = writing => {}
        () = reading => {}
    }
    let _ = tokio::time::timeout(LAST, to_page.close()).await;
}

type Chrome =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Keep a view for its page, and a while without it, until it ends.
async fn keep(
    door: Arc<Door>,
    browser: String,
    mut joins: mpsc::UnboundedReceiver<Page>,
    here: Arc<AtomicBool>,
) {
    let Some(first) = joins.recv().await else {
        return;
    };
    let mut page = Some(first);
    let why = look(&door, &browser, &mut joins, &here, &mut page).await;
    if let (Some(why), Some(page)) = (why, page) {
        let _ = page.tell.send(told(&json!({ "ended": why })));
    }
}

/// What a page said, or for ever while there's none. None: it's gone.
async fn heard(page: &mut Option<Page>) -> Option<String> {
    match page {
        Some(page) => page.says.recv().await,
        None => std::future::pending().await,
    }
}

/// Carry both ways, in Chrome and to whichever page is there: why the view is over, where that's to be told.
async fn look(
    door: &Arc<Door>,
    browser: &str,
    joins: &mut mpsc::UnboundedReceiver<Page>,
    here: &AtomicBool,
    page: &mut Option<Page>,
) -> Option<&'static str> {
    const FAILED: Option<&str> = Some("failed");
    let mut view = View::new(page.as_ref()?.asked.clone());
    let mut starting = Box::pin(tokio::time::timeout(
        START,
        tokio_tungstenite::connect_async(browser),
    ));
    let mut to_chrome: Option<SplitSink<Chrome, Message>> = None;
    let mut from_chrome: Option<SplitStream<Chrome>> = None;
    let mut again = tokio::time::interval(AGAIN);
    let far = || tokio::time::Instant::now() + Duration::from_secs(1 << 30);
    // The time told, at once and then less and less often; and when a Chrome with no page has waited long enough.
    let mut tell_in = Duration::ZERO;
    let mut tell_at = tokio::time::Instant::now();
    let mut end_at = far();
    let mut out = Out::default();
    loop {
        if let Some(to) = to_chrome.as_mut() {
            for call in out.chrome.drain(..) {
                if to.send(told(&call)).await.is_err() {
                    return FAILED;
                }
            }
        }
        if let Some(page) = page.as_ref() {
            for m in out.page.drain(..) {
                let _ = page.tell.send(m);
            }
        }
        if view.over {
            return None;
        }
        out = tokio::select! {
            started = &mut starting, if from_chrome.is_none() => match started {
                Ok(Ok((chrome, _))) => {
                    let (to, from) = chrome.split();
                    (to_chrome, from_chrome) = (Some(to), Some(from));
                    view.start()
                }
                _ => return FAILED,
            },
            m = async {
                match from_chrome.as_mut() {
                    Some(from) => from.next().await,
                    None => std::future::pending().await,
                }
            } => match m {
                Some(Ok(Message::Text(t))) => match view.chrome_says(&t) {
                    Ok(out) => out,
                    Err(()) => return FAILED,
                },
                Some(Ok(Message::Close(_)) | Err(_)) | None => return FAILED,
                Some(Ok(_)) => Out::default(),
            },
            said = heard(page) => match said {
                Some(t) => {
                    let (out, act) = view.page_says(&t, clock());
                    if act {
                        door.note(Use::Act);
                    }
                    out
                }
                None => {
                    *page = None;
                    here.store(false, Ordering::Relaxed);
                    end_at = tokio::time::Instant::now() + KEPT;
                    view.left()
                }
            },
            next = joins.recv() => match next {
                // Its page again, or that page's own later connection, before the end of the one before was seen.
                Some(next) => {
                    let out = view.joined(next.asked.clone());
                    *page = Some(next);
                    here.store(true, Ordering::Relaxed);
                    end_at = far();
                    (tell_in, tell_at) = (Duration::ZERO, tokio::time::Instant::now());
                    out
                }
                // Newer views took its place.
                None => return Some("elsewhere"),
            },
            () = tokio::time::sleep_until(tell_at), if page.is_some() => {
                tell_in = (tell_in * 2).clamp(Duration::from_secs(1), TELL);
                tell_at = tokio::time::Instant::now() + tell_in;
                Out { page: vec![told(&json!({ "now": clock() }))], ..Out::default() }
            }
            () = tokio::time::sleep_until(end_at), if page.is_none() => return None,
            // A server that stopped is mostly being started again: the app shows as soon as it answers.
            _ = again.tick(), if view.nothing && view.shown => {
                let mut out = Out::default();
                if tokio::net::TcpStream::connect(("localhost", view.asked.port)).await.is_ok() {
                    view.nothing = false;
                    view.tries += 1;
                    let path = view.asked.path.clone();
                    view.open(&mut out, &path);
                }
                out
            }
        };
    }
}

/// What a person would call it, for saying that it wasn't done.
fn kind(method: &str, params: &Value) -> &'static str {
    match method {
        "Input.dispatchKeyEvent" | "Input.insertText" => "typed",
        "Input.dispatchMouseEvent" if params["type"] == "mouseWheel" => "scroll",
        "Input.dispatchMouseEvent" => "press",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    impl View {
        fn hears(&mut self, text: &str) -> (Out, bool) {
            self.page_says(text, clock())
        }
    }

    fn view() -> View {
        let mut v = View::new(Asked {
            view: "v".into(),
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
    fn key(k: &str, ago: u64) -> String {
        json!({ "key": { "down": true, "key": k, "text": k }, "at": clock() - ago }).to_string()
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
        let (out, act) = v.hears(r#"{"drawn":true}"#);
        assert!(!act);
        assert_eq!(out.chrome[0]["params"]["sessionId"], 7);
        // Nothing is left to say was drawn.
        assert!(v.hears(r#"{"drawn":true}"#).0.chrome.is_empty());
        for quiet in [
            r#"{"size":[390,700,2]}"#,
            r#"{"show":false}"#,
            r#"{"dark":true}"#,
            r#"{"mouse":{"do":"move","x":1,"y":1}}"#,
            r#"{"mouse":{"do":"up","x":1,"y":1}}"#,
            r#"{"nonsense":1}"#,
            "not json",
        ] {
            assert!(!v.hears(quiet).1, "{quiet}");
        }
        assert!(v.hears(&key("a", 0)).1);
        let go = json!({ "go": "/two", "at": clock() });
        assert!(v.hears(&go.to_string()).1);
    }

    #[test]
    fn a_press_lands_where_the_person_saw_it() {
        let mut v = view();
        let press = json!({ "mouse": { "do": "down", "x": 10, "y": 20.5, "button": "left", "clicks": 1 }, "at": clock() });
        let (out, _) = v.hears(&press.to_string());
        assert_eq!(out.chrome[0]["params"]["x"], 20.0);
        assert_eq!(out.chrome[0]["params"]["y"], 41.0);
        assert_eq!(out.chrome[0]["sessionId"], "S");
    }

    #[test]
    fn whats_late_isnt_done_nor_anything_after_it_until_the_page_has_heard() {
        let mut v = view();
        assert_eq!(
            methods(&v.hears(&key("a", 0)).0),
            ["Input.dispatchKeyEvent"]
        );
        let (out, act) = v.hears(&key("b", FRESH_MS + 1000));
        assert!(out.chrome.is_empty() && !act);
        assert_eq!(said(&out)[0]["late"], 1);
        assert_eq!(said(&out)[0]["what"], "typed");
        // Fresh again, but typed before the page heard: it would go in without what was before it.
        let (out, act) = v.hears(&key("c", 0));
        assert!(out.chrome.is_empty() && said(&out).is_empty() && !act);
        // A button held down is let go all the same.
        let up = r#"{"mouse":{"do":"up","x":1,"y":1,"button":"left"}}"#;
        assert_eq!(
            methods(&v.hears(up).0),
            ["Input.dispatchMouseEvent", "Runtime.evaluate"]
        );
        // Only that refusal's own answer ends it.
        v.hears(r#"{"heard":0}"#);
        assert!(v.hears(&key("d", 0)).0.chrome.is_empty());
        v.hears(r#"{"heard":1}"#);
        assert_eq!(
            methods(&v.hears(&key("e", 0)).0),
            ["Input.dispatchKeyEvent"]
        );
        // One that doesn't say when is late too.
        assert_eq!(said(&v.hears(r#"{"go":"/x"}"#).0)[0]["late"], 2);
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
        let yes = json!({ "answer": { "yes": true }, "at": clock() }).to_string();
        assert_eq!(v.hears(&yes).0.chrome[0]["params"]["accept"], true);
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
    fn whats_done_before_the_app_is_there_is_nothing_and_blocks_nothing() {
        let mut v = View::new(view().asked);
        let (out, act) = v.hears(r#"{"text":"x"}"#);
        assert!(!act && out.page.is_empty() && out.chrome.is_empty());
        v.chrome_says(r#"{"id":1,"result":{"targetId":"T"}}"#)
            .unwrap();
        v.chrome_says(r#"{"id":2,"result":{"sessionId":"S"}}"#)
            .unwrap();
        assert!(v.hears(&key("a", 0)).1);
    }

    #[test]
    fn a_page_that_joins_again_finds_the_app_as_it_was() {
        let mut v = view();
        let at = r#"{"method":"Page.navigatedWithinDocument","params":{"frameId":"T","url":"http://localhost:3000/form"}}"#;
        v.chrome_says(at).unwrap();
        let asks = r#"{"method":"Page.javascriptDialogOpening","params":{"type":"confirm","message":"Sure?"}}"#;
        v.chrome_says(asks).unwrap();
        v.hears(&key("late", FRESH_MS + 1000));
        assert!(!methods(&v.left()).contains(&"Page.startScreencast"));
        let mut asked = v.asked.clone();
        asked.path = "/".into();
        let out = v.joined(asked);
        assert_eq!(said(&out)[0], json!({ "at": "/form" }));
        assert_eq!(said(&out)[1]["asks"]["words"], "Sure?");
        assert!(methods(&out).contains(&"Page.startScreencast"));
        assert!(!methods(&out).contains(&"Page.navigate"));
        assert!(v.hears(&key("a", 0)).1);
    }

    #[test]
    fn something_that_answers_with_no_page_is_said_and_left_alone() {
        let mut v = view();
        let fails = r#"{"method":"Page.frameNavigated","params":{"frame":{"unreachableUrl":"http://localhost:3000/"}}}"#;
        for tries in 0..TRIES {
            v.tries = tries;
            assert_eq!(
                said(&v.chrome_says(fails).unwrap()),
                [json!({ "nothing": true })]
            );
        }
        v.tries = TRIES;
        assert_eq!(
            said(&v.chrome_says(fails).unwrap()),
            [json!({ "odd": true })]
        );
        assert!(!v.nothing);
    }

    #[test]
    fn a_third_view_ends_one_nobody_is_at_before_the_oldest_and_a_page_joins_its_own() {
        let page = |view: &str| {
            let (tell, telling) = mpsc::unbounded_channel();
            let (_, says) = mpsc::unbounded_channel();
            let mut asked = super::tests::view().asked;
            asked.view = view.into();
            (Page { asked, tell, says }, telling)
        };
        let names = || {
            let views = VIEWS.lock().unwrap();
            views.iter().map(|v| v.view.clone()).collect::<Vec<_>>()
        };
        let (mut desktop, _) = enter(page("desktop").0).unwrap();
        let (mut phone, phone_here) = enter(page("phone").0).unwrap();
        desktop.try_recv().unwrap();
        phone.try_recv().unwrap();
        // The phone again, before its old connection is known to be gone: its own view, and nobody else's end.
        assert!(enter(page("phone").0).is_none());
        assert!(phone.try_recv().is_ok());
        assert_eq!(names(), ["desktop", "phone"]);
        phone_here.store(false, Ordering::Relaxed);
        let (_third, _) = enter(page("third").0).unwrap();
        assert_eq!(names(), ["desktop", "third"]);
        assert!(matches!(
            phone.try_recv(),
            Err(mpsc::error::TryRecvError::Disconnected)
        ));
        let (_fourth, _) = enter(page("fourth").0).unwrap();
        assert_eq!(names(), ["third", "fourth"]);
    }

    /// Somebody types over a line that stalls and comes back, in thousands of orders. Whatever happens, what goes in
    /// of each stretch typed is its beginning, with nothing missing from the middle, and nothing goes in long after.
    #[test]
    fn over_any_line_what_goes_in_has_no_hole_and_isnt_old() {
        let mut refusals = 0;
        for seed in 1..=3000u64 {
            let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
            let mut random = |below: u64| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state % below
            };
            let mut v = view();
            let mut now = 1_000_000u64;
            // Each way a line, first in, first out: when each thing on it arrives.
            let mut up = VecDeque::<(u64, String)>::new();
            let mut down = VecDeque::<(u64, Value)>::new();
            // The page: how far ahead of its own count the machine's clock is, at best; what was refused; and the
            // stretch being typed, which ends each time the keyboard is given back.
            let (mut ahead, mut refused) = (None::<i64>, None::<u64>);
            let (mut stretch, mut next) = (0u64, 0u64);
            let mut taken: Vec<Vec<u64>> = vec![Vec::new()];
            down.push_back((now, json!({ "now": now })));
            for _ in 0..200 {
                now += random(400);
                let slow = if random(12) == 0 {
                    random(9_000)
                } else {
                    random(300)
                };
                if random(10) == 0 {
                    let due = down.back().map_or(0, |d| d.0).max(now + slow);
                    down.push_back((due, json!({ "now": now })));
                }
                while down.front().is_some_and(|d| d.0 <= now) {
                    let told = down.pop_front().unwrap().1;
                    if let Some(said) = told["now"].as_i64() {
                        // The page counts from a zero of its own.
                        let here = now as i64 - 777;
                        ahead = Some(ahead.unwrap_or(i64::MIN).max(said - here));
                    }
                    if let Some(late) = told["late"].as_u64() {
                        refused = Some(late);
                        (stretch, next) = (stretch + 1, 0);
                        taken.push(Vec::new());
                    }
                }
                if let Some(ahead) = ahead {
                    let due = up.back().map_or(0, |u: &(u64, String)| u.0).max(now + slow);
                    if let Some(late) = refused.take() {
                        up.push_back((due, json!({ "heard": late }).to_string()));
                    }
                    let at = now as i64 - 777 + ahead;
                    let typed = json!({ "text": format!("{stretch} {next} {now}"), "at": at });
                    up.push_back((due, typed.to_string()));
                    next += 1;
                }
                while up.front().is_some_and(|u| u.0 <= now) {
                    let (out, _) = v.page_says(&up.pop_front().unwrap().1, now);
                    for call in &out.chrome {
                        let words = call["params"]["text"].as_str().unwrap();
                        let n: Vec<u64> = words.split(' ').map(|n| n.parse().unwrap()).collect();
                        taken[n[0] as usize].push(n[1]);
                        // A time told late makes the page's clock slow, so it refuses sooner, never later.
                        assert!(now - n[2] <= FRESH_MS, "seed {seed}: {} ms old", now - n[2]);
                    }
                    for told in said(&out) {
                        refusals += 1;
                        let due = down.back().map_or(0, |d| d.0).max(now + slow);
                        down.push_back((due, told));
                    }
                }
            }
            for stretch in &taken {
                assert!(
                    stretch.iter().copied().eq(0..stretch.len() as u64),
                    "seed {seed}: {stretch:?}"
                );
            }
        }
        assert!(refusals > 1000, "{refusals}");
    }
}
