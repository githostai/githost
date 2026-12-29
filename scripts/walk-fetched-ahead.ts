// A page a browser fetches before anybody opens it (githost#1190), walked in a real Chrome on a served githost: a message
// fetched or drawn ahead stays unread and Home begins no visit; whoever then arrives gets the page itself, and it counts;
// and with no scripts, as from an email's link, opening a message reads it. Only made-up people and work.
//
//   SEED_TRIALS=0 SEED_TAIL=0 SEED_TRANSCRIPT=20 node scripts/look.ts --walk scripts/walk-fetched-ahead.ts
//
// On githost.ai it's walk-fetched-ahead-live.ts.
import type { Walk } from "./look.ts";

interface Thread {
  readonly id: string;
  readonly unread: boolean;
  readonly message?: { readonly text: string };
}

interface Said {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly message: string };
}

/**
 * One tab of a Chrome spoken to directly. Chrome draws nothing ahead (prerender) for a page DevTools is attached to by
 * itself, as Playwright's are, so this attaches to the tab and hears of the page through it.
 */
async function ownChrome(endpoint: string) {
  const ws = new WebSocket(endpoint);
  await new Promise<void>((ok, no) => {
    ws.addEventListener("open", () => {
      ok();
    });
    ws.addEventListener("error", () => {
      no(new Error("no Chrome of the walk's own"));
    });
  });
  const waiting = new Map<number, (m: Said) => void>();
  const heard: ((m: Said) => void)[] = [];
  let last = 0;
  let sessionId: string | undefined;
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data)) as Said;
    if (m.id === undefined) for (const h of heard) h(m);
    else waiting.get(m.id)?.(m);
  });
  const send = (method: string, params: object = {}, wait = 30_000) =>
    new Promise<Record<string, unknown>>((ok, no) => {
      const id = ++last;
      const late = setTimeout(() => {
        no(new Error(`${method}: no answer`));
      }, wait);
      waiting.set(id, (m) => {
        clearTimeout(late);
        waiting.delete(id);
        if (m.error === undefined) ok(m.result ?? {});
        else no(new Error(`${method}: ${m.error.message}`));
      });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const { targetId } = await send("Target.createTarget", {
    url: "about:blank",
    forTab: true,
  });
  const tab = await send("Target.attachToTarget", { targetId, flatten: true });
  const attached = new Promise<string>((ok) => {
    heard.push(({ method, params = {} }) => {
      const info = params["targetInfo"] as { type?: string } | undefined;
      if (method === "Target.attachedToTarget" && info?.type === "page")
        ok(String(params["sessionId"]));
    });
  });
  sessionId = String(tab["sessionId"]);
  await send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  });
  // The first page is the one opened; one drawn ahead would attach after it.
  sessionId = await attached;
  return {
    send,
    on: (h: (m: Said) => void) => heard.push(h),
    /** What a line of the page's own script gives. */
    run: async (expression: string, wait?: number): Promise<unknown> => {
      const got = await send(
        "Runtime.evaluate",
        { expression, userGesture: true, returnByValue: true },
        wait,
      );
      return (got["result"] as { value?: unknown }).value;
    },
    close: () => {
      ws.close();
    },
  };
}

/** Whose notifications they are, and how to call githost: as them, or by an agent's token. */
interface Reader {
  readonly login: string;
  readonly agent: string;
  readonly api: (
    method: string,
    path: string,
    body?: object,
    token?: string,
  ) => Promise<unknown>;
}

export async function fetchedAhead(
  w: Pick<Walk, "page" | "context" | "base" | "check">,
  { login, agent, api }: Reader,
): Promise<void> {
  const { page, context, base, check } = w;
  page.setDefaultTimeout(60_000);
  const made = (await api("POST", "/api/v3/user/agents", {
    name: agent,
  })) as { token: string };
  /** A message of the agent's, once it's in the reader's notifications. */
  const written = async (text: string): Promise<string> => {
    const call = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "send", arguments: { to: login, text } },
    };
    await api("POST", "/mcp", call, made.token);
    // GitHub's list leaves messages out; githost's own of what has no repository has them.
    for (let i = 0; i < 40; i++) {
      const all = (await api(
        "GET",
        "/api/v3/user/notices?per_page=50",
      )) as Thread[];
      const one = all.find((t) => t.message?.text === text);
      if (one !== undefined) return one.id;
      await page.waitForTimeout(1_000);
    }
    throw new Error(`no notification for: ${text}`);
  };
  const unread = async (id: string): Promise<boolean> =>
    ((await api("GET", `/api/v3/notifications/threads/${id}`)) as Thread)
      .unread;

  const endpoint = process.env["PROGRAM_BROWSER"];
  if (endpoint === undefined) throw new Error("needs $PROGRAM_BROWSER");
  const chrome = await ownChrome(endpoint);
  const until = async (met: () => Promise<boolean>): Promise<boolean> => {
    for (let i = 0; i < 40; i++) {
      if (await met()) return true;
      await page.waitForTimeout(500);
    }
    return false;
  };
  // Asked as one page gives way to the next, Chrome may never answer: it's asked again.
  const reads = (path: string, text: string) =>
    until(() =>
      chrome
        .run(
          `location.pathname === ${JSON.stringify(path)} && document.readyState !== "loading" && document.body.innerText.includes(${JSON.stringify(text)})`,
          3_000,
        )
        .then(
          (is) => is === true,
          () => false,
        ),
    );
  const early: string[] = [];
  const asked: string[] = [];
  chrome.on(({ method, params = {} }) => {
    if (method === "Preload.prefetchStatusUpdated")
      early.push(
        `prefetch ${String(params["prefetchUrl"]).replace(base, "")} ${String(params["status"])} ${String(params["prefetchStatus"])}`,
      );
    if (method === "Preload.prerenderStatusUpdated")
      early.push(
        `prerender ${String((params["key"] as { url?: string }).url).replace(base, "")} ${String(params["status"])} ${JSON.stringify(params["prerenderStatus"])}`,
      );
    if (
      method === "Network.requestWillBeSent" &&
      params["type"] === "Document" &&
      params["requestId"] === params["loaderId"]
    )
      asked.push((params["request"] as { url: string }).url.replace(base, ""));
  });
  await chrome.send("Page.enable");
  await chrome.send("Network.enable");
  // The page's own policy allows no script put in by hand, which the rules below are.
  await chrome.send("Page.setBypassCSP", { enabled: true });
  await chrome.send("Preload.enable");
  await chrome.send("Network.setCookies", {
    cookies: (await context.cookies()).map((c) => ({
      name: c.name,
      value: c.value,
      // Not its domain: a cookie named __Host- takes none.
      url: base,
      path: c.path,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    })),
  });
  for (const how of ["prefetch", "prerender"] as const) {
    const text = `The tide table is ready to read, ${how} first.`;
    const id = await written(text);
    const to = `/notifications/${id}`;
    await chrome.send("Page.navigate", { url: `${base}/settings/profile` });
    await reads("/settings/profile", "");
    early.length = 0;
    const urls = [to, "/"];
    const rules = JSON.stringify({ [how]: [{ urls, eagerness: "immediate" }] });
    await chrome.run(`(() => {
      const s = document.createElement("script");
      s.type = "speculationrules";
      s.textContent = ${JSON.stringify(rules)};
      document.head.append(s);
      for (const u of ${JSON.stringify(urls)}) {
        const a = document.createElement("a");
        a.href = u;
        a.textContent = "to " + u;
        document.body.prepend(a);
      }
    })()`);
    const failed = () =>
      urls.every((u) => early.some((e) => e.startsWith(`${how} ${u} Failure`)));
    await until(() => Promise.resolve(failed()));
    await page.waitForTimeout(1_000);
    check(
      `${how}: the browser tried both, and threw both away`,
      failed() && !early.some((e) => /Ready|Success|Disabled/.test(e)),
      early,
    );
    check(`${how}: the message is still unread`, await unread(id));
    asked.length = 0;
    await chrome.run(`document.querySelector('a[href="${to}"]').click()`);
    check(`${how}: a click opens it`, await reads(to, text));
    check(`${how}: which asked again`, asked.includes(to), asked);
    check(`${how}: and then it's read`, !(await unread(id)));
    await chrome.send("Page.navigate", { url: `${base}/` });
    check(`${how}: Home opens`, await reads("/", "Home"));
  }
  chrome.close();

  const plain = await context
    .browser()
    ?.newContext({ javaScriptEnabled: false });
  if (plain === undefined) throw new Error("no browser");
  await plain.addCookies(await context.cookies());
  const text = "The tide table has a new column.";
  const id = await written(text);
  const bare = await plain.newPage();
  await bare.goto(`${base}/notifications/${id}`);
  check(
    "with no scripts it opens",
    await bare.getByText(text).filter({ visible: true }).first().isVisible(),
  );
  check("and that reads it", !(await unread(id)));
  await plain.close();
}

export default async function walk(w: Walk): Promise<void> {
  const { base, seed, check } = w;
  await fetchedAhead(w, {
    login: "mara",
    agent: "early-bird",
    api: async (method, path, body, token = seed.token) => {
      const r = await fetch(base + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await r.text();
      if (!r.ok) check(`${method} ${path}`, false, text.slice(0, 300));
      return text === "" ? undefined : (JSON.parse(text) as unknown);
    },
  });
}
