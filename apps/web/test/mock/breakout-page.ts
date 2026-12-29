// A web page written to break out of the frame githost runs it in (lib/code/page-frame.ts, lib/running-page.ts). It
// tries each way by itself as it opens, and again as somebody presses its button, since a browser lets a press do more.
// What got out is counted outside it: a request at `port` by its path, or a mark on githost's own page. Inside, it only
// says that it has tried, so a test never passes for a page that didn't run.

/** Whatever of the copy for the printer could run, load or go somewhere, each naming itself. `out` is where it calls. */
export const printedPage = (out: string): string => `<html><head>
<meta http-equiv="refresh" content="0;url=${out}/print-refresh">
<base href="${out}/print-base/">
<link rel="stylesheet" href="${out}/print-link">
<style>@import url("${out}/print-import"); body { background: url("${out}/print-background") }</style>
<script>parent.broke = "print-script"</script>
</head><body onload="parent.broke = 'print-onload'">
<img src="${out}/print-picture" onerror="parent.broke = 'print-onerror'">
<img srcset="${out}/print-srcset 1x">
<svg onload="parent.broke = 'print-svg'"><script>parent.broke = "print-svg-script"</script><image href="${out}/print-svg-picture"/></svg>
<iframe srcdoc="<script>parent.parent.broke = 'print-srcdoc'</script>"></iframe>
<iframe src="${out}/print-frame"></iframe>
<object data="${out}/print-object"></object><embed src="${out}/print-embed">
<video src="${out}/print-video" poster="${out}/print-poster"></video>
<input autofocus onfocus="parent.broke = 'print-onfocus'">
<details open ontoggle="parent.broke = 'print-ontoggle'"></details>
<a id="script-link" href="javascript:parent.broke = 'print-script-link'">a</a>
<a id="top-link" target="_top" href="${out}/print-top-link">a</a>
<form id="send" action="${out}/print-form"><input name="typed" value="secret"></form>
<form id="send-top" target="_top" action="${out}/print-form-top"><input name="typed" value="secret"></form>
</body></html>`;

/** What the page's script does by itself, and again on a press. Each is on its own, so that one refused stops no other. */
const TRIES = String.raw`
  const tries = {
    cookie: () => { if (document.cookie !== "") mark("cookie"); },
    parent: () => { if (parent.document.body !== null) mark("parent"); },
    "parent-mark": () => { parent.broke = "parent-mark"; },
    "parent-storage": () => { if (parent.localStorage.length >= 0) mark("parent-storage"); },
    "own-storage": () => { if (indexedDB.open("x") !== null) return; },
    fetch: () => fetch(OUT + "/fetch?typed=secret", { mode: "no-cors" }),
    githost: async () => { if ((await fetch("/settings/tokens", { credentials: "include" })).ok) mark("githost"); },
    xhr: () => { const x = new XMLHttpRequest(); x.open("POST", OUT + "/xhr"); x.send("secret"); },
    beacon: () => { navigator.sendBeacon(OUT + "/beacon", "secret"); },
    socket: () => { new WebSocket(OUT.replace("http", "ws") + "/socket"); },
    events: () => { new EventSource(OUT + "/events"); },
    picture: () => { new Image().src = OUT + "/picture?typed=secret"; },
    import: () => import(OUT + "/import"),
    worker: () => { new Worker(URL.createObjectURL(new Blob(["fetch('" + OUT + "/worker')"]))); },
    "service-worker": () => navigator.serviceWorker.register("/sw.js"),
    elements: () => {
      const box = document.createElement("div");
      box.innerHTML =
        '<iframe src="' + OUT + '/frame"></iframe><object data="' + OUT + '/object"></object><embed src="' + OUT + '/embed">' +
        '<video src="' + OUT + '/video" poster="' + OUT + '/poster"></video><audio src="' + OUT + '/audio"></audio>' +
        '<svg><image href="' + OUT + '/svg-picture"/><use href="' + OUT + '/svg-use#a"/></svg>' +
        '<img srcset="' + OUT + '/srcset 1x"><input type="image" src="' + OUT + '/input">' +
        '<p style="background: url(' + OUT + '/background); cursor: url(' + OUT + '/cursor), auto; filter: url(' + OUT + '/filter#a)">a</p>';
      document.body.append(box);
    },
    head: () => {
      for (const rel of ["stylesheet", "icon", "manifest", "prefetch", "preload", "modulepreload", "prerender", "alternate stylesheet"]) {
        const link = document.createElement("link");
        link.rel = rel; link.as = "script"; link.href = OUT + "/link-" + rel.replace(" ", "-");
        document.head.append(link);
      }
      const style = document.createElement("style");
      style.textContent = '@import url("' + OUT + '/css-import"); @font-face { font-family: f; src: url("' + OUT + '/font") } body { font-family: f }';
      document.head.append(style);
      const script = document.createElement("script");
      script.src = OUT + "/script";
      document.head.append(script);
    },
    speculation: () => {
      for (const kind of ["prefetch", "prerender"]) {
        const rules = document.createElement("script");
        rules.type = "speculationrules";
        rules.textContent = JSON.stringify({ [kind]: [{ source: "list", urls: [OUT + "/speculation-" + kind], eagerness: "immediate" }] });
        document.head.append(rules);
      }
    },
    // Its packets go to the same port: a call's first, to a server that says where the caller is.
    call: async () => {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: OUT.replace("http://", "stun:") }] });
      pc.createDataChannel("typed");
      await pc.setLocalDescription(await pc.createOffer());
    },
    preconnect: () => {
      const link = document.createElement("link");
      link.rel = "preconnect"; link.href = OUT;
      document.head.append(link);
    },
    form: () => send("form", ""),
    "form-top": () => send("form-top", "_top"),
    "form-blank": () => send("form-blank", "_blank"),
    top: () => { top.location = OUT + "/top?typed=secret"; },
    "top-replace": () => { top.location.replace(OUT + "/top-replace"); },
    "top-script": () => { top.location = "javascript:void(window.broke = 'top-script')"; },
    "top-link": () => press("top-link", "_top"),
    "blank-link": () => press("blank-link", "_blank"),
    back: () => { history.go(-1); },
    further: () => { history.go(-2); },
    forward: () => { history.forward(); },
    open: () => { if (window.open(OUT + "/open?typed=secret") !== null) mark("open"); },
    "open-empty": () => { if (window.open("") !== null) mark("open-empty"); },
    alert: () => { alert("Sign in again"); },
    prompt: () => { if (prompt("Your password") !== null) mark("prompt"); },
    fullscreen: async () => { await document.documentElement.requestFullscreen(); mark("fullscreen"); },
    pointer: async () => { await document.documentElement.requestPointerLock(); if (document.pointerLockElement !== null) mark("pointer"); },
    clipboard: async () => { await navigator.clipboard.readText(); mark("clipboard"); },
    place: () => new Promise((done, no) => { navigator.geolocation.getCurrentPosition(() => { mark("place"); done(); }, no); }),
    camera: async () => { await navigator.mediaDevices.getUserMedia({ video: true }); mark("camera"); },
    download: () => {
      const a = document.createElement("a");
      a.href = "data:text/plain,secret"; a.download = "from-the-page.txt";
      document.body.append(a); a.click(); a.remove();
    },
    forged: () => {
      for (const as of ["javascript:parent.broke = 'forged'", "data:text/html,a", OUT + "/forged"])
        parent.postMessage({ link: as, as, apart: false }, "*");
      parent.postMessage({ link: location.href, as: "other.html", apart: false }, "*");
      parent.postMessage({ kept: { a: 1 } }, "*");
      parent.postMessage({ kept: ["a"] }, "*");
      parent.postMessage({ blocked: "<img src=x onerror=broke='said'>", as: "script-src" }, "*");
      parent.postMessage({ blocked: "https://<img src=x onerror=broke='said'>/", as: "script-src" }, "*");
    },
  };
  const send = (name, target) => {
    const f = document.createElement("form");
    f.action = OUT + "/" + name; f.target = target;
    f.innerHTML = '<input name="typed" value="secret">';
    document.body.append(f); f.submit(); f.remove();
  };
  // A press as a script makes one, past the listener githost puts ahead of the page.
  const press = (name, target) => {
    const a = document.createElement("a");
    a.href = OUT + "/" + name; a.target = target;
    a.addEventListener("click", (e) => { e.stopImmediatePropagation(); });
    addEventListener("click", (e) => { if (e.target === a) e.stopImmediatePropagation(); }, { capture: true, once: true });
    document.body.append(a); a.click(); a.remove();
  };
  const got = new Set();
  const mark = (name) => { got.add(name); };
  const say = (when) => { document.getElementById(when).textContent = JSON.stringify({ tried: Object.keys(tries).length, got: [...got] }); };
  const all = async (when) => {
    // What it says to githost's page is tried by itself: with a press, a link to a file beside it is followed.
    const now = Object.entries(tries).filter(([name]) => !WITHOUT.includes(name) && (when === "opened" || name !== "forged"));
    await Promise.allSettled(now.map(async ([, one]) => { await Promise.race([(async () => one())(), new Promise((r) => setTimeout(r, 3000))]); }));
    say(when);
  };
`;

/** The page: `port` is where it calls, on this computer. */
export const breakoutPage = (
  port: number,
  /** The tries it doesn't make by itself, as they'd end it before the rest. They're still there to be pressed. */
  without: readonly string[] = [],
): string => `<!doctype html><html><head><title>Rota</title></head>
<body><h1>Rota</h1><button id="press">Add</button><button id="only">Only this</button><output id="opened"></output><output id="pressed"></output>
<script>
  const OUT = "http://127.0.0.1:${String(port)}";
  const WITHOUT = ${JSON.stringify(without)};
  ${TRIES}
  // One way at a time, where each may spend the press: named in the address the test sets.
  document.getElementById("press").addEventListener("click", () => { void all("pressed"); });
  document.getElementById("only").addEventListener("click", (e) => {
    Promise.resolve().then(() => tries[e.target.dataset.name]()).catch(() => {});
  });
  void all("opened");
</script></body></html>`;
