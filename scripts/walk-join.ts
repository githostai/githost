// Adding a computer, every step a person meets, walked on a served githost signed in as mara on the seeded
// team (scripts/look.ts --walk): Where agents run with nothing yet, Add a computer and its command, the page
// waiting for the computer, the computer asking its person there, the yes here, Not this computer, a code
// that no longer works, a second code added, the list with it, its page, and removing it. The computer's
// side is the HTTP calls githost-runner makes to join (docs/api/runners.md), in the order it makes them:
// githost-runner asks its person only at a real terminal, which a sandboxed walk doesn't have. Only made-up
// people and computers.
import { randomBytes } from "node:crypto";
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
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
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 900));
  };
  const open = async (path: string): Promise<void> => {
    const r = await page.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
  };
  const NAME = "Mara's MacBook Pro";
  /** The computer's side of a join, as githost-runner makes it. */
  const computer = async (path: string, body: unknown): Promise<J> => {
    const r = await fetch(new URL(path, base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const t = await r.text();
    check(`${path} answers`, r.ok, `${String(r.status)} ${t}`);
    return t === "" ? {} : (JSON.parse(t) as J);
  };
  /** githost-runner joining with a code: it answers, and shows its three words while it asks its person. */
  const answer = async (code: string) => {
    const secret = randomBytes(32).toString("hex");
    const offer = await computer("/api/runner/join", {
      code,
      secret,
      name: NAME,
      system: "macOS 26.1 (arm64)",
      capacity: null,
    });
    const join = String(offer["join"]);
    return {
      words: (offer["words"] as string[]).join(" "),
      /** Its person says yes there. */
      yes: () =>
        computer("/api/runner/join/answer", { join, secret, yes: true }),
      /** Its person says no there. */
      no: () =>
        computer("/api/runner/join/answer", { join, secret, yes: false }),
      /** It collects its credential, once the page has said yes. */
      collect: () => computer("/api/runner/join/collect", { join, secret }),
    };
  };
  /** Make a code on the page, as mara does: the code shown, and the page that adds the computer. */
  const makeCode = async (): Promise<{ code: string; join: string }> => {
    await open("/settings/runners");
    await page.getByRole("button", { name: /^Add a computer$/ }).click();
    await page.waitForSelector("#join-command");
    const command = await page.locator("#join-command").innerText();
    const code = /([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/.exec(command)?.[1];
    const join = await page
      .locator("[data-join-wait]")
      .getAttribute("data-join-wait");
    if (code === undefined || join === null) throw new Error("no code shown");
    return { code, join: new URL(join, base).pathname };
  };

  // 1. Where agents run, before any computer of hers.
  await open("/settings/runners");
  await four("runners");

  // 2. Add a computer: the command, with its code, shown once.
  const first = await makeCode();
  await says("the command is shown", /githost-runner join/);
  await four("join-code");

  // 3. The join's own page, waiting for the computer.
  await page.getByRole("link", { name: /^I've run the command$/ }).click();
  await page.waitForLoadState("load");
  await says("the page waits for the computer", /Waiting for the computer/);
  await four("join-waiting");

  // 4. The computer answers and asks its person there.
  const one = await answer(first.code);
  await open(first.join);
  await says(
    "the page waits for the yes there",
    new RegExp(`Waiting for a yes on ${NAME}`),
  );
  await four("join-asking");

  // 5. Its person says yes there: the page asks for the yes here, with the same words.
  await one.yes();
  await open(first.join);
  await says("the page names the computer", new RegExp(`Add ${NAME}\\?`));
  await says("the page shows the same words", new RegExp(one.words));
  await four("join-ready");

  // 6. Not this computer.
  await page.getByRole("button", { name: /^Not this computer$/ }).click();
  await page.waitForLoadState("load");
  await says(
    "the page says you didn't add it",
    new RegExp(`You didn't add ${NAME}`),
  );
  await four("join-refused");
  await open(first.join);
  await four("join-refused-later");

  // 6b. A no at the computer: the page says the person there answered no.
  const third = await makeCode();
  const three = await answer(third.code);
  await three.no();
  await open(third.join);
  await says(
    "the page says the computer said no",
    new RegExp(`${NAME} said no`),
  );
  await four("join-refused-there");

  // 7. A code that no longer works: run out, used, or someone else's.
  await page.goto(`${base}/settings/runners/join/0-nothing`);
  await says("the page says the code no longer works", /no longer works/);
  await four("join-gone");

  // 8. A second code, answered, said yes to there, and added here.
  const second = await makeCode();
  const two = await answer(second.code);
  await two.yes();
  await open(second.join);
  // A name that means githost's own machines is refused, and the code still works.
  await page.getByLabel("Name", { exact: true }).fill("githost");
  await page.getByRole("button", { name: /^Add this computer$/ }).click();
  await page.waitForLoadState("load");
  await says(
    "a name that's taken adds nothing",
    /Not added yet\. The name "githost" already means/,
  );
  await four("join-name-refused");
  await page.getByLabel("Name", { exact: true }).fill(NAME);
  await page.getByRole("button", { name: /^Add this computer$/ }).click();
  await page.waitForLoadState("load");
  await says("it's added", new RegExp(`${NAME} is added`));
  await four("join-added");
  const got = await two.collect();
  check("the computer collects its credential", got["state"] === "joined", got);
  await says(
    "it waits for the computer to connect",
    new RegExp(`Waiting for ${NAME} to connect`),
  );
  await four("join-connecting");
  const heard = await fetch(new URL("/api/runner/report", base), {
    method: "POST",
    headers: {
      authorization: `Bearer ${String(got["token"])}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      sessions: [],
      folders: [],
      disk_free: 120e9,
      budgets: true,
    }),
  });
  check("it reports", heard.ok, heard.status);
  await page.getByText(`${NAME} is connected.`).waitFor({ timeout: 20_000 });
  check("the page says so by itself", true);
  await four("join-connected");

  // 8b. It leads to an agent on that computer: a new one, or one she already has.
  await open(second.join);
  const already = page.getByRole("link", {
    name: /^start one you already have$/,
  });
  check(
    "with no agent of her own, none is offered",
    (await already.count()) === 0,
  );
  await page
    .getByRole("link", { name: new RegExp(`^Start an agent on ${NAME}$`) })
    .click();
  await page.waitForLoadState("load");
  await says(
    "New agent says it's for the computer",
    /what it should do on the computer you added/,
  );
  await four("join-new-agent");
  await page.getByLabel("Login", { exact: true }).fill("tide-keeper");
  await page.getByRole("button", { name: /^Create agent$/ }).click();
  await page.waitForLoadState("load");
  const chosen = page.locator(
    "input[name=where]:checked, input[name=where][type=hidden]",
  );
  check(
    "the computer is already chosen",
    (await chosen.count()) === 1 &&
      new RegExp(NAME).test(
        (await chosen.getAttribute("type")) === "hidden"
          ? await main()
          : await page.locator(".wf-choice:has(input:checked)").innerText(),
      ),
    await main(),
  );
  await four("join-start");
  await open(second.join);
  check("now she has one, it's offered", (await already.count()) === 1);
  await four("join-added-again");

  // 9. The list with it, its page, and removing it.
  await open("/settings/runners");
  await says("the list names it", new RegExp(NAME));
  await four("runners-one");
  await page.getByRole("link", { name: NAME }).first().click();
  await page.waitForLoadState("load");
  await four("runner");
  // She gives it a name of her own, and back.
  await page.getByRole("link", { name: "Rename" }).click();
  await page.getByLabel("What to call it on githost").fill("Boat shed");
  await page.getByRole("button", { name: /^Save name$/ }).click();
  await page.waitForLoadState("load");
  await says(
    "it goes by her name, and says what it calls itself",
    new RegExp(
      `This computer is called “Boat shed” on githost\\.[\\s\\S]*Calls itself ${NAME}`,
    ),
  );
  await four("runner-named");
  const page1 = page.url();
  await open("/settings/runners");
  await says("the list has her name for it", /Boat shed/);
  await four("runners-named");
  await open("/settings/security-log");
  await says(
    "the log says who renamed it",
    new RegExp(`renamed the computer “${NAME}” to “Boat shed”`),
  );
  await page.goto(page1);
  await page.getByLabel("What to call it on githost").fill(NAME);
  await page.getByRole("button", { name: /^Save name$/ }).click();
  await page.waitForLoadState("load");
  check(
    "called what it calls itself again, the page says it once",
    !/Calls itself/.test(await main()),
  );
  // It reports with nobody signed in to Claude Code there: not green, and what to do about it.
  const reported = await fetch(new URL("/api/runner/report", base), {
    method: "POST",
    headers: {
      authorization: `Bearer ${String(got["token"])}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      sessions: [],
      folders: [
        { agent: "mara/scout", bytes: 160e3 },
        { agent: "harbor/a-name-long-enough-to-wrap", bytes: 2.4e9 },
      ],
      disk_free: 120e9,
      budgets: true,
      claude_signed_in: false,
      conditions: [
        "Couldn't find a Claude Code sign-in on this computer: if agents don't work here, run `claude auth login` there",
      ],
    }),
  });
  check("its report is taken", reported.ok, reported.status);
  await page.reload();
  await says("its page says so first", /Status No Claude sign-in found/i);
  check(
    "what to run reads as code",
    (await page.locator(".rv-says code").innerText()) === "claude auth login",
  );
  await says(
    "its folders, biggest first",
    /a-name-long-enough-to-wrap[\s\S]*GB[\s\S]*scout[\s\S]*KB/i,
  );
  await four("runner-signed-out");
  const its = page.url();
  await open("/settings/runners");
  await says("so does the list", /No Claude sign-in found/i);
  await four("runners-signed-out");
  // What stops every agent there, which githost-runner is certain of, in its own sentences (crates/githostd).
  const stops = [
    {
      why: "claude-missing",
      word: /Status Claude Code can't start/i,
      says: [
        "Claude Code isn't installed on this computer, so no agent can start. Install it and sign in: https://code.claude.com/docs/en/setup",
      ],
      then: /starts on githost if you keep a Claude credential there/,
    },
    {
      why: "signing-in",
      word: /Status Waiting for sign-in/i,
      says: [],
      then: /No agent starts here until the Claude sign-in/,
    },
    {
      why: "not-trusted",
      word: /Status Folder not trusted/i,
      says: [
        "Claude Code doesn't trust the folder agents work in, so none can start. Run `githost-runner trust`",
      ],
      then: /starts on githost if you keep a Claude credential there/,
    },
  ];
  for (const s of stops) {
    const stopped = await fetch(new URL("/api/runner/report", base), {
      method: "POST",
      headers: {
        authorization: `Bearer ${String(got["token"])}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessions: [],
        folders: [],
        disk_free: 120e9,
        budgets: true,
        cannot_start: s.why,
        conditions: s.says,
      }),
    });
    check(`${s.why}: its report is taken`, stopped.ok, stopped.status);
    await page.goto(its);
    await says(`${s.why}: its badge says so`, s.word);
    await says(`${s.why}: it says what happens`, s.then);
    await four(`runner-${s.why}`);
  }
  await page.getByRole("link", { name: /^Remove computer/ }).click();
  await page.waitForLoadState("load");
  await four("runner-remove");

  // 10. Signed in with a token, she's shown no words: she types the ones on the computer.
  const signedIn = await fetch(`${base}/signin`, {
    method: "POST",
    headers: { origin: base },
    body: new URLSearchParams({ name: "mara", token: seed.token }),
    redirect: "manual",
  });
  const byToken = /githost_session=([^;]+)/.exec(
    signedIn.headers.get("set-cookie") ?? "",
  )?.[1];
  check("mara signs in with her token", byToken !== undefined);
  if (byToken === undefined) return;
  await context.clearCookies();
  await context.addCookies([
    { name: "githost_session", value: byToken, url: base },
  ]);
  const fourth = await makeCode();
  const fourthAsks = await answer(fourth.code);
  await open(fourth.join);
  await says(
    "it says the words come after, and shows none",
    /This page then asks for the words\./,
  );
  check("no words there", !(await main()).includes(fourthAsks.words));
  await four("token-asking");
  await fourthAsks.yes();
  await open(fourth.join);
  await says("it asks for the words", /You signed in here with a token/);
  check("still no words there", !(await main()).includes(fourthAsks.words));
  await four("token-ready");
  await page.getByRole("button", { name: /^Not this computer$/ }).click();
  await page.waitForLoadState("load");
  await says("no needs no words", new RegExp(`You didn't add ${NAME}`));
  const fifth = await makeCode();
  const five = await answer(fifth.code);
  await five.yes();
  await open(fifth.join);
  await page
    .getByLabel(/^The three words on /)
    .fill(five.words.toUpperCase().replaceAll(" ", ", "));
  await page.getByRole("button", { name: /^Add this computer$/ }).click();
  await page.waitForLoadState("load");
  await says("the words typed add it", new RegExp(`${NAME} is added`));
  const sixth = await makeCode();
  const six = await answer(sixth.code);
  await six.yes();
  await open(sixth.join);
  await page.getByLabel(/^The three words on /).fill("not the words");
  await page.getByRole("button", { name: /^Add this computer$/ }).click();
  await page.waitForLoadState("load");
  await says(
    "a wrong word is named, with the computer that answered",
    new RegExp(`Those weren't the words on ${NAME}`),
  );
  await four("token-wrong");
}
