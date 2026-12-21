// What an app's requests and answers lose and gain on the way between a browser and the machine. The app
// is somebody's own program, so it's told what a program behind any proxy is told, and nothing of
// githost's: not the pass that let the browser in, and not who is looking.
import { appOrigin, isPort } from "@githost/lib/app-address";
import type { AppAddress } from "@githost/lib/app-address";

/** The cookies githost keeps at an app's address. Over http (a local githost), without the prefix. */
const COOKIES = { pass: "githost_app", state: "githost_app_state" } as const;
type AppCookie = keyof typeof COOKIES;

function cookieName(cookie: AppCookie, secure: boolean): string {
  return (secure ? "__Host-" : "") + COOKIES[cookie];
}

const OURS = new Set(
  (["pass", "state"] as const).flatMap((c) => [
    cookieName(c, true),
    cookieName(c, false),
  ]),
);

const nameOf = (pair: string): string => pair.split("=", 1)[0]?.trim() ?? "";

/** One of githost's cookies as this request has it. */
function readCookie(req: Request, name: string): string | undefined {
  for (const pair of (req.headers.get("cookie") ?? "").split(";"))
    if (nameOf(pair) === name) return pair.slice(pair.indexOf("=") + 1).trim();
  return undefined;
}

/** A Set-Cookie for one of githost's: this address alone, never a script's, never another site's form's. */
function formatCookie(
  name: string,
  value: string,
  maxAge: number,
  secure: boolean,
): string {
  return (
    `${name}=${value}; Path=/; Max-Age=${String(maxAge)}; HttpOnly; SameSite=Lax` +
    (secure ? "; Secure" : "")
  );
}

/** Request headers that end here: this hop's, Cloudflare's, and what a client says about its own address. */
const DROPPED = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "accept-encoding",
  "cookie",
  "forwarded",
  "cdn-loop",
  "true-client-ip",
  "x-real-ip",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
]);
const DROPPED_PREFIXES = ["x-githost-", "x-forwarded-", "cf-"];

/**
 * The headers the app on `port` is sent for `req`, a request from its own page at `origin`. It's told of a visit to
 * `http://localhost:<port>`, all the way through: the door sends that `Host`, and the page's origin says the same
 * here, with nothing about being forwarded. Frameworks compare the two before they take a form, each its own way,
 * and this is the one answer that Django, Next.js and Rails all accept (program#474). Only the app's own pages get
 * this far (admit.ts), so an origin rewritten is never somebody else's.
 */
function toApp(req: Request, origin: string, port: number): Headers {
  const out = new Headers();
  for (const [name, value] of req.headers)
    if (!DROPPED.has(name) && !DROPPED_PREFIXES.some((p) => name.startsWith(p)))
      out.append(name, value);
  const cookies = (req.headers.get("cookie") ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair !== "" && !OURS.has(nameOf(pair)));
  if (cookies.length > 0) out.set("cookie", cookies.join("; "));
  const local = `http://localhost:${String(port)}`;
  if (out.get("origin") === origin) out.set("origin", local);
  const referer = out.get("referer");
  if (referer?.startsWith(origin + "/") === true)
    out.set("referer", local + referer.slice(origin.length));
  // Compressed once, by Cloudflare, on its way to the browser: not in the machine as well.
  out.set("accept-encoding", "identity");
  return out;
}

/** An app's own address for itself, as this browser would reach it: another port of the machine too. */
function rewriteLocation(
  location: string,
  at: AppAddress,
  apps: string,
): string {
  const match =
    /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::(\d{1,5}))?(?=[/?#]|$)/i.exec(
      location,
    );
  if (match === null) return location;
  const port = match[1] === undefined ? at.port : Number(match[1]);
  if (!isPort(port)) return location;
  return appOrigin({ ...at, port }, apps) + location.slice(match[0].length);
}

/** A cookie the app sets, for this address alone; undefined for one with a name of githost's. */
function rewriteCookie(cookie: string): string | undefined {
  if (OURS.has(nameOf(cookie))) return undefined;
  return cookie
    .split(";")
    .filter((part, i) => i === 0 || nameOf(part).toLowerCase() !== "domain")
    .join(";");
}

/** No cache but the person's own browser keeps a private page, whatever the app says. */
function privateCache(value: string | null): string {
  const kept = (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(
      (part) => part !== "" && !/^(public|private|s-maxage)\b/i.test(part),
    );
  return ["private", ...kept].join(", ");
}

/** The headers the browser is sent for the app's answer. */
function toBrowser(app: Headers, at: AppAddress, apps: string): Headers {
  const out = new Headers();
  for (const [name, value] of app)
    if (
      name !== "set-cookie" &&
      // It would sign the person out of this page, and the ones beside it.
      name !== "clear-site-data" &&
      name !== "cdn-cache-control" &&
      name !== "cloudflare-cdn-cache-control" &&
      name !== "connection" &&
      name !== "keep-alive" &&
      name !== "transfer-encoding" &&
      !name.startsWith("x-githost-")
    )
      out.append(name, value);
  for (const cookie of app.getSetCookie()) {
    const kept = rewriteCookie(cookie);
    if (kept !== undefined) out.append("set-cookie", kept);
  }
  const location = app.get("location");
  if (location !== null)
    out.set("location", rewriteLocation(location, at, apps));
  out.set("cache-control", privateCache(app.get("cache-control")));
  // Its own process in the browser, apart from every other port's page.
  out.set("origin-agent-cluster", "?1");
  return out;
}

export { cookieName, formatCookie, readCookie, toApp, toBrowser };
