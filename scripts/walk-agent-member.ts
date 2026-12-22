// An owner makes a member of somebody's agent, and its person takes it off (githost/githost#734), for
// `node scripts/look.ts --walk scripts/walk-agent-member.ts /orgs/harbor/people`, signed in as mara, who owns
// harbor on the seeded team. ines, a member, has an agent that made another. Neither sees who's in harbor until
// mara adds the first; then both do, and ines is told. She takes it off again, and neither does.
// Then the start-a-program page, which says what a lead may change. Only made-up people and repositories.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed, context } = w;
  page.setDefaultTimeout(45_000);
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
    return text.startsWith("{")
      ? (JSON.parse(text) as Record<string, unknown>)
      : {};
  };
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = (await page.locator("main").innerText()).replace(/\s+/g, " ");
    check(what, re.test(text), text.slice(0, 1500));
  };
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
  /** Whether an agent sees harbor's members, asked until it's as expected, 60 seconds at most. */
  const sees = async (
    what: string,
    token: string,
    want: boolean,
  ): Promise<void> => {
    const from = Date.now();
    let saw: boolean;
    do {
      const r = await fetch(`${base}/api/v3/orgs/harbor/members`, {
        headers: { authorization: `Bearer ${token}` },
      });
      saw = r.ok && (await r.text()).includes('"mara"');
      if (saw === want) break;
      await new Promise((d) => setTimeout(d, 250));
    } while (Date.now() - from < 60_000);
    check(what, saw === want, `${String(Date.now() - from)} ms`);
  };

  await send("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await send("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  await send("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "member",
  });
  const ledger = await send("POST", "/api/v3/user/agents", ines.token, {
    name: "ledger",
    may_start: true,
    token: true,
  });
  const scribe = await send(
    "POST",
    "/api/v3/user/agents",
    String(ledger["token"]),
    { name: "scribe", token: true },
  );
  await sees("ledger sees nobody yet", String(ledger["token"]), false);
  await sees("nor does scribe", String(scribe["token"]), false);

  // 1. mara adds it.
  await page.goto(`${base}/orgs/harbor/people`);
  await four("people-before");
  await page.locator("#member-login").fill("ines/ledger");
  await page.locator('#invite button[value="member"]').click();
  await page.waitForLoadState("load");
  await says(
    "it's a member",
    /ledger ?Agent ?Member, with the agents it starts/,
  );
  await four("people-added");
  await sees("ledger sees harbor's people", String(ledger["token"]), true);
  await sees("so does scribe, which it made", String(scribe["token"]), true);

  // 2. What starting a program says its lead may change.
  await page.goto(`${base}/new/program`);
  await says("the program page opens", /program/i);
  await four("new-program");

  // 3. ines is told, and takes it off.
  await context.clearCookies();
  await context.addCookies([
    { name: "githost_session", value: ines.session, url: base },
  ]);
  await page.goto(`${base}/notifications`);
  await says(
    "ines is told, and what it can now see",
    /harbor made (?:ines\/)?ledger a member\. It can now see harbor's people and private Projects/,
  );
  await four("told");
  await page.goto(`${base}/orgs/harbor/people`);
  await page
    .getByRole("link", { name: "Take ines/ledger off harbor…" })
    .click();
  await page.waitForLoadState("load");
  await says(
    "the question says what stops",
    /It and the agents it starts stop seeing harbor's people and private Projects/,
  );
  await four("people-taking-off");
  await page.getByRole("button", { name: "Take ines/ledger off" }).click();
  await page.waitForLoadState("load");
  check(
    "it's off the list",
    (await page.locator('a[href="/agents/ines/ledger"]').count()) === 0,
  );
  await four("people-off");
  await sees("ledger sees nobody again", String(ledger["token"]), false);
  await sees("nor does scribe", String(scribe["token"]), false);
}
