// A site administrator stepping into what's somebody else's (githost/githost#766), walked on a served githost signed
// in as mara on the seeded team (scripts/look.ts --walk). noor is locked out: mara makes a link that signs in to
// noor's account, saying why, and noor gets back in with it. mara gives ines a role on noor's repository, and
// revokes noor's agent from its page. noor finds each in the Inbox and in the security log: who, what, why, and
// when the link was used. Only made-up people. Run with GITHOST_CRONS=1: auth's cron takes a sign-in link's making
// and use on to the log.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

/** How long a notice may take: auth's cron takes a link's entries on every other minute, and the rest come sooner. */
const TOLD_WITHIN_MS = 4 * 60_000;

const LOCKED_OUT = "Noor lost their phone and called me";
const NIGHT = "Noor asked for a second pair of eyes tonight";
const LOOPING = "It was opening the same issue over and over";

/** It waits for the cron. */
export const minutes = 15;

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const send = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  };
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");

  // 1. mara makes noor a link, on the page that asks her why.
  for (const login of ["noor", "ines"])
    await send("PUT", `/api/admin/accounts/${login}`, seed.token, {
      token: false,
    });
  await page.goto(`${base}/settings/instance/sign-in#links`);
  await page.locator("#link-login").fill("noor");
  await page.locator("#link-why").fill(LOCKED_OUT);
  await four("link-asks-why");
  await page.locator("#link-why").press("Enter");
  await page.waitForLoadState();
  const made = await page.content();
  const url = /https?:\/\/[^"<\s]+\/signin\/link\?code=[\w-]+/.exec(made)?.[0];
  check(
    "the page shows the link",
    url !== undefined,
    (await main()).slice(0, 600),
  );
  if (url === undefined) return;

  // 2. noor gets back in with it, then has a repository and an agent.
  const noor = await signInByLink(base, url, "noor", "ines");
  await send("POST", "/api/v3/user/repos", noor.token, { name: "tides" });
  await send("POST", "/api/v3/user/agents", noor.token, {
    name: "lookout",
    grant: { permissions: { issues: "write" }, repositories: ["noor/tides"] },
  });

  // 3. mara gives ines a role on it, and revokes the agent from its page.
  await send(
    "PUT",
    `/api/admin/repos/${encodeURIComponent("noor/tides")}/grants/ines`,
    seed.token,
    { role: "write", reason: NIGHT },
  );
  await page.goto(`${base}/agents/noor/lookout?confirm=revoke#credentials`);
  const asks = await main();
  check(
    "the page says who's told",
    /Noor is told that you did this, and why/.test(asks),
    asks.slice(0, 900),
  );
  await page.locator("#revoke-why").fill(LOOPING);
  await four("revoke-asks-why");
  await page.locator("#revoke-why").press("Enter");
  await page.waitForLoadState();

  // 4. noor's Inbox has all four.
  await page
    .context()
    .addCookies([{ name: "githost_session", value: noor.session, url: base }]);
  const wanted: readonly (readonly [string, string])[] = [
    [
      "the link made",
      `mara, a site administrator, made a link that signs in to your account. Their reason: “${LOCKED_OUT}.”`,
    ],
    [
      "the link used",
      `Somebody signed in to your account with the link mara, a site administrator, made. Their reason: “${LOCKED_OUT}.” If that wasn't you, sign out everywhere.`,
    ],
    [
      "the role",
      `mara, a site administrator, gave ines Write in tides. Their reason: “${NIGHT}.”`,
    ],
    [
      "the agent",
      `mara, a site administrator, revoked lookout. Their reason: “${LOOPING}.”`,
    ],
  ];
  const from = Date.now();
  let inbox = "";
  do {
    await page.goto(`${base}/notifications`);
    inbox = await main();
    if (wanted.every(([, line]) => inbox.includes(line))) break;
    await page.waitForTimeout(2_000);
  } while (Date.now() - from < TOLD_WITHIN_MS);
  for (const [what, line] of wanted)
    check(`noor hears of ${what}`, inbox.includes(line), inbox.slice(0, 1600));
  check(
    "each once",
    // Their account being made is the fifth.
    (inbox.match(/Unread: /g) ?? []).length === wanted.length + 1,
    inbox.slice(0, 1600),
  );
  await four("inbox");

  // 5. And in the security log, with why; and how the browser came in.
  await page.goto(`${base}/settings/security-log`);
  const log = await main();
  for (const reason of [LOCKED_OUT, NIGHT, LOOPING])
    check(`the log says “${reason}”`, log.includes(reason), log.slice(0, 1600));
  await four("security-log");
  await page.goto(`${base}/settings/sign-in`);
  const browsers = await main();
  check(
    "the browser that came by the link says so",
    /by an administrator's sign-in link/.test(browsers),
    browsers.slice(0, 900),
  );
}
