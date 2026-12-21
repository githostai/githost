// Which requests a browser may make to an app's address, before anything asks who's looking. The pass is a
// cookie, which a browser also sends with requests another site's page makes, so where a request comes from
// is judged first, by the headers a page can't set (Sec-Fetch-*, and Origin on a WebSocket). An address
// takes its own page's requests, and a person going there; nothing from another page, another port's or
// another machine's included: each is an origin of its own.

/** Why a request is refused, as said to whoever is building the app. */
type Refusal = "from-elsewhere" | "no-origin" | "no-fetch-headers";

/** Whether this is a person's browser going to a page: a top-level GET, never a frame or a script. */
function isPage(req: Request): boolean {
  return (
    req.method === "GET" &&
    req.headers.get("sec-fetch-mode") === "navigate" &&
    req.headers.get("sec-fetch-dest") === "document" &&
    !isSocket(req)
  );
}

function isSocket(req: Request): boolean {
  return req.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/**
 * Whether a person opened this page, by a click or the address bar, and not the page itself: a visit. WebKit doesn't
 * say (Playwright's 27.2, program#474), so there a page opened by a person is no visit either.
 */
function isVisit(req: Request): boolean {
  return isPage(req) && req.headers.get("sec-fetch-user") === "?1";
}

/** Whether `req` may go on to the app at `origin`: undefined if so, else why not. */
function refuse(req: Request, origin: string): Refusal | undefined {
  // A WebSocket's handshake says which page opened it, always, and no page can change it.
  if (isSocket(req)) {
    const from = req.headers.get("origin");
    if (from === null) return "no-origin";
    return from === origin ? undefined : "from-elsewhere";
  }
  const site = req.headers.get("sec-fetch-site");
  if (site === null) return "no-fetch-headers";
  if (site === "same-origin" || isPage(req)) return undefined;
  return "from-elsewhere";
}

const WORDS: Readonly<Record<Refusal, string>> = {
  "from-elsewhere":
    "This address takes requests from its own pages only. If your app's front end and its API are on " +
    "different ports, have the front end's server pass the API's requests on (in Vite, `server.proxy`), " +
    "so the browser uses one address.",
  "no-origin": "This address takes a live connection from its own pages only.",
  "no-fetch-headers":
    "This address is for a browser. From a terminal, use `gh codespace ports forward`, or `gh codespace ssh`.",
};

/** The refusal as an answer: plain words, for a browser's console or whoever is debugging. */
function refusal(why: Refusal): Response {
  return new Response(WORDS[why] + "\n", {
    status: 403,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export type { Refusal };
export { isPage, isSocket, isVisit, refusal, refuse };
