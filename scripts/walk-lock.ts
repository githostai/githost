// Locking a conversation from its page, in a repository of its own, harbor/moorings: mara, who may triage, opens
// Lock conversation in the sidebar, locks an issue as resolved, and sees it locked with Unlock offered; an agent
// that may only read sees it locked with no box to comment in and no lock control; mara unlocks it. A pull
// request offers the same control.
import type { Walk } from "./look.ts";

const REPO = "harbor/moorings";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed, context } = w;
  page.setDefaultTimeout(20_000);
  const api = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? {} : JSON.parse(text)) as T;
  };
  await api("POST", "/orgs/harbor/repos", {
    name: "moorings",
    description: "Who's tied up where.",
  });
  await api("PUT", `/repos/${REPO}/contents/README.md`, {
    message: "Add README.md",
    content: Buffer.from("# moorings\n").toString("base64"),
  });
  const issue = await api<{ number: number }>("POST", `/repos/${REPO}/issues`, {
    title: "Berth 12's cleat is loose",
    body: "The aft cleat on berth 12 turns by hand. Two boats have tied up to it this week.",
  });
  const n = String(issue.number);
  await api("POST", `/repos/${REPO}/issues/${n}/comments`, {
    body: "Bolted down this morning, and checked with a 40 kg pull.",
  });
  // Someone who may only read: an agent granted issues and contents to read, signed in with its own token.
  const reader = await api<{ login: string; token: string }>(
    "POST",
    "/orgs/harbor/agents",
    {
      name: "tide-reader",
      grant: {
        permissions: { issues: "read", contents: "read" },
        repositories: [REPO],
      },
    },
  );
  const signin = await fetch(`${base}/signin`, {
    method: "POST",
    headers: { origin: base },
    body: new URLSearchParams({ name: reader.login, token: reader.token }),
    redirect: "manual",
  });
  const cookie = /githost_session=([^;]+)/.exec(
    signin.headers.get("set-cookie") ?? "",
  )?.[1];
  check("the reader signs in", cookie !== undefined, signin.status);

  const at = `/${REPO}/issues/${n}`;
  const main = async () =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (
    name: string,
    path: string,
    ready?: () => Promise<void>,
  ) => {
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(`${base}${path}`);
        if (ready !== undefined) await ready();
        check(
          `${name} fits ${String(width)}`,
          await page.evaluate<boolean>(
            "document.documentElement.scrollWidth <= document.documentElement.clientWidth",
          ),
        );
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
  };

  // Unlocked, as mara: the control is closed until opened.
  await four("unlocked", at, async () => {
    await page.locator("#side-lock summary").click();
  });
  const text = await main();
  check(
    "the control says what locking does",
    /Only people with write access can comment on this issue while it's locked/.test(
      text,
    ),
    text.slice(-800),
  );
  await page.selectOption("#lock-reason", "resolved");
  await page.locator('#side-lock button:has-text("Lock conversation")').click();
  await page.waitForURL(/done=/);
  const locked = await main();
  check(
    "it says it locked",
    /Locked the conversation\./.test(locked),
    locked.slice(0, 600),
  );
  check(
    "it reads as locked as resolved",
    /The conversation is locked as resolved: only people with write access can comment\./.test(
      locked,
    ),
    locked,
  );
  check("Unlock is offered", /Unlock conversation/.test(locked));
  const wire = await api<{
    locked: boolean;
    active_lock_reason: string | null;
  }>("GET", `/repos/${REPO}/issues/${n}`);
  check(
    "the API says locked as resolved",
    wire.locked && wire.active_lock_reason === "resolved",
    wire,
  );
  await four("locked-writer", at);

  // As the reader: locked, nothing to comment in, no control.
  const mine = await context.cookies(base);
  await context.clearCookies();
  await context.addCookies([
    { name: "githost_session", value: cookie ?? "", url: base },
  ]);
  await page.goto(`${base}${at}`);
  const seen = await main();
  check(
    "the reader sees it locked as resolved",
    /The conversation is locked as resolved/.test(seen),
    seen,
  );
  check(
    "the reader has no box to comment in",
    (await page.locator("#new-comment textarea").count()) === 0,
  );
  check(
    "the reader isn't offered the lock",
    (await page.locator("#side-lock").count()) === 0,
  );
  await four("locked-reader", at);
  await context.clearCookies();
  await context.addCookies(mine);

  // Unlocked again, as mara.
  await page.goto(`${base}${at}`);
  await page
    .locator('#side-lock button:has-text("Unlock conversation")')
    .click();
  await page.waitForURL(/done=/);
  const open = await main();
  check(
    "it says it unlocked",
    /Unlocked the conversation\./.test(open),
    open.slice(0, 600),
  );
  check(
    "it no longer reads as locked",
    !/The conversation is locked/.test(open),
  );
  check(
    "the timeline has both",
    /locked this conversation|locked as resolved/i.test(open) &&
      /unlocked/i.test(open),
    open,
  );

  // A pull request offers the same.
  await api("POST", `/repos/${REPO}/git/refs`, {
    ref: "refs/heads/berth-14",
    sha: (
      await api<{ object: { sha: string } }>(
        "GET",
        `/repos/${REPO}/git/ref/heads/main`,
      )
    ).object.sha,
  });
  await api("PUT", `/repos/${REPO}/contents/berths.md`, {
    message: "Add berth 14",
    branch: "berth-14",
    content: Buffer.from("14: free\n").toString("base64"),
  });
  const pull = await api<{ number: number }>("POST", `/repos/${REPO}/pulls`, {
    title: "Open berth 14",
    head: "berth-14",
    base: "main",
  });
  await page.goto(`${base}/${REPO}/pull/${String(pull.number)}`);
  await page.locator("#side-lock summary").click();
  await page.selectOption("#lock-reason", "too heated");
  await page.locator('#side-lock button:has-text("Lock conversation")').click();
  await page.waitForURL(/done=/);
  const pulled = await main();
  check(
    "a pull request locks too",
    /The conversation is locked as too heated/.test(pulled),
    pulled.slice(0, 1200),
  );
  await four("pull-locked", `/${REPO}/pull/${String(pull.number)}`);
}
