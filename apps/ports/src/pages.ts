// The few pages githost itself shows at an app's address, where the app has none to show. They ask for
// nothing, since nobody should ever type anything into a page at an address an app can also serve.
//
// Unasked calls: none. The timer is the page's own, in a browser, and each time it asks is a request.
import { VERIFY_PERIOD_S } from "@githost/lib/shed";

const STYLE = `
:root{color-scheme:light dark;--fg:#1f2328;--muted:#59636e;--bg:#fff;--line:#d1d9e0}
@media (prefers-color-scheme:dark){:root{--fg:#f0f6fc;--muted:#9198a1;--bg:#0d1117;--line:#3d444d}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{max-width:30rem;padding:2rem}
h1{text-wrap:balance;font-size:1.5rem;line-height:1.25;margin:0 0 .5rem}
p{margin:0 0 1rem;color:var(--muted)}
code{font:.875em ui-monospace,monospace;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:.1em .35em}
a{color:inherit}
`;

const escapeHtml = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ] ?? c,
  );

/** `body` is HTML this module wrote; anything from elsewhere in it is escaped. */
function page(
  status: number,
  title: string,
  body: string,
  script = "",
): Response {
  const nonce = crypto.randomUUID();
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${escapeHtml(title)}</title><style nonce="${nonce}">${STYLE}</style></head>` +
      `<body><main><h1>${escapeHtml(title)}</h1>${body}</main>` +
      (script === "" ? "" : `<script nonce="${nonce}">${script}</script>`) +
      `</body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        "referrer-policy": "no-referrer",
        // How the page below knows it's still this one.
        "x-githost-app": "none",
      },
    },
  );
}

/**
 * Nothing listens there yet. It asks again every two seconds, and becomes the app once there is one: for ten
 * minutes, and not for as long as a forgotten tab stays open (each ask is a call to the machine).
 */
function nothingListens(port: number): Response {
  return page(
    502,
    `Nothing is running on port ${String(port)} yet`,
    `<p id="said">Start your app on this machine and it opens here by itself. It can listen on <code>localhost</code>.</p>`,
    `const t=setInterval(async()=>{try{const r=await fetch(location.href,{cache:"no-store"});if(!r.headers.has("x-githost-app"))location.reload()}catch{}},2000);` +
      `setTimeout(()=>{clearInterval(t);document.getElementById("said").textContent="Start your app on this machine, then reload this page."},600000)`,
  );
}

/** A page of another site sent the browser here, a form posted from another app's page above all. */
function fromElsewhere(): Response {
  return page(
    403,
    "Another page can't send this here",
    `<p>This address takes requests from its own pages only, and this came from another one.</p>` +
      `<p>If your app's front end and its API are on different ports, have the front end's server pass the API's requests on (in Vite, <code>server.proxy</code>), so the browser uses one address.</p>`,
  );
}

function cookiesBlocked(): Response {
  return page(
    400,
    "Your browser didn't keep a cookie this page needs",
    `<p>githost sets one here to know it's you. <a href="/">Open the page again</a>, and if you see this again, allow cookies for this address.</p>`,
  );
}

function cantOpen(githost: string): Response {
  return page(
    404,
    "There's nothing here you can open",
    `<p>Either the machine is gone or it isn't one you can open. <a href="${escapeHtml(githost)}/">Go to githost</a></p>`,
  );
}

/** The address's network has sent too many passes or codes nobody here knows (serve.ts `admit`). */
function tooMany(): Response {
  const res = page(
    429,
    "Too many tries from your network",
    `<p>githost lets one network open apps here only so many times a minute, and yours has reached that. It's the network's count, not anything you did. <a href="">Try again</a> in a minute.</p>`,
  );
  res.headers.set("retry-after", String(VERIFY_PERIOD_S));
  return res;
}

function unavailable(): Response {
  return page(
    503,
    "githost couldn't reach the machine",
    `<p>It may be back in a moment. <a href="">Try again</a></p>`,
  );
}

export {
  cantOpen,
  cookiesBlocked,
  fromElsewhere,
  nothingListens,
  tooMany,
  unavailable,
};
