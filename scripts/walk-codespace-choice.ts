// A person's own codespace offered on an agent's start form (githost/program#474), for
// `node scripts/look.ts --walk scripts/walk-codespace-choice.ts /codespaces`, signed in as
// mara on the seeded team: an agent made, whose start form offers to make a codespace; one made from there and
// back; and its start form, where the codespace is a choice after her computers with what a start does there and that agents there act as themselves; chosen, the Sessions
// tab names it. Served without containers, no machine comes up behind the codespace, so it reads as not standing
// by, and the line says a start brings it up. Only made-up people and repositories.
import { joinComputer } from "../tests/runner/join.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const text = await main();
    check(what, re.test(text), text.slice(0, 900));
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

  // 1. An agent made, before she has a codespace: the step after Create offers to make one, and comes back.
  await page.goto(`${base}/settings/agents?new=1`);
  await page.locator("#agent-login").fill("tern");
  await page.locator("#agent-repo-1").fill("harbor/host");
  await page.locator('button[value="create"]').click();
  await page.waitForLoadState("load");
  await says("it's made", /tern is made/);
  const make = page.getByRole("link", {
    name: /make a codespace|in a codespace/,
  });
  check("it offers to make a codespace", (await make.count()) === 1);
  await four("no-codespace");

  // 2. A codespace of hers, made from there as a person makes one, and back to the agent.
  await make.click();
  await page.waitForLoadState("load");
  check(
    "it's the new codespace page, coming back after",
    /^\/codespaces\/new\?next=/.test(page.url().replace(base, "")),
    page.url(),
  );
  const repo = page.locator("[name=repo]");
  if ((await repo.count()) > 0 && (await repo.inputValue()) === "")
    await repo.fill("harbor/host");
  await page.locator("form[data-cn] button[type=submit]").click();
  await page.waitForLoadState("load");
  const made = page.url().replace(base, "");
  check("a codespace is made", /^\/codespaces\//.test(made), made);
  // The codespace's page leads back to where she came from, as `next` names it.
  await page
    .getByRole("link", { name: /back to /i })
    .first()
    .click();
  await page.waitForLoadState("load");
  check(
    "it's back at tern's start form",
    /\/agents\/mara\/tern\?/.test(page.url()),
    page.url(),
  );

  // The start form offers the codespace after her computers, with what a start does there and that agents there act as themselves.
  const choice = page.locator(".wf-choice", {
    hasText: /, your codespace/,
  });
  check("the codespace is a choice", (await choice.count()) === 1);
  await choice.locator("input").check();
  await says(
    "it says what a start does there, and that agents there act as themselves",
    /On \S+, your codespace A start brings it up and runs githost-runner there\.( |, then waits for you to sign in to Claude\. )Agents there work under their own names\./,
  );
  check(
    "no offer to make one now she has one",
    (await page
      .getByRole("link", { name: /make a codespace|in a codespace/ })
      .count()) === 0,
  );
  await four("start-form");

  // 3. Chosen on the Sessions tab, its place says it by name.
  await page.goto(`${base}/agents/mara/tern?tab=sessions&where=1`);
  const there = page.locator(".wf-choice", { hasText: /, your codespace/ });
  check("the Sessions tab offers it too", (await there.count()) === 1);
  await there.locator("input").check();
  await four("choose-where");
  await page.getByRole("button", { name: /^Save$/ }).click();
  await page.waitForLoadState("load");
  await says("its place names the codespace", /Runs on \S+, your codespace\./);
  await four("sessions-tab");

  // 4. Any of her codespaces: agents may work in none of them yet, so it says so and links the one to act on.
  const any = page.locator(".wf-choice", { hasText: /^\s*In your codespaces/ });
  await page.goto(`${base}/agents/mara/tern?tab=sessions&where=1`);
  check("any of her codespaces is a choice", (await any.count()) === 1);
  await any.locator("input").check();
  await says(
    "it says agents can't work in any of them now, and that it's only there",
    /In your codespaces Agents can't work in any of them now\. The agent never runs anywhere else\./,
  );
  const letIn = any.getByRole("link", { name: /^Let agents work in / });
  check(
    "it links that codespace's page",
    (await letIn.getAttribute("href")) === made.replace(/[?#].*$/, ""),
    `${String(await letIn.getAttribute("href"))} for ${made}`,
  );
  await four("in-codespaces");
  await page.getByRole("button", { name: /^Save$/ }).click();
  await page.waitForLoadState("load");
  await says("its place is her codespaces", /Runs in your codespaces\./);
  await four("in-codespaces-kept");

  // A start there is refused with what to do, and nothing sends it anywhere else.
  await page.goto(`${base}/agents/mara/tern?tab=sessions&start=1`);
  check(
    "the start form marks it",
    await any.locator("input").isChecked(),
    await main(),
  );
  await page.locator("#start-message").fill("Tidy the harbor notes");
  await page
    .getByRole("button", { name: /^Start/ })
    .last()
    .click();
  await page.waitForLoadState("load");
  await says(
    "a start there says why it didn't, and what to press",
    /didn't start: agents may work in none of your codespaces now\. Press Let agents work here on /,
  );
  await four("in-codespaces-refused");

  // 5. A program's lead can be kept there too.
  await page.goto(`${base}/new/program`);
  check("a program's page offers it", (await any.count()) === 1, await main());
  await any.locator("input").check();
  check(
    "it doesn't ask for a Claude key while it can't run on githost",
    !(await page.locator("[data-sp-key]").isVisible()),
  );
  await four("program");

  // 6. An agent asleep on her laptop when she chooses her codespaces still wakes there: its page says so, with Stop
  // beside it, and once it's stopped and started again it isn't said any more.
  const laptop = await joinComputer(base, {
    session: seed.session,
    name: "studio",
  });
  const runner = async (path: string, body: object): Promise<unknown> => {
    const r = await fetch(`${base}/api/runner${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${laptop.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return r.status === 200 ? await r.json() : null;
  };
  await page.goto(`${base}/agents/mara/tern?tab=sessions&where=1`);
  await page
    .locator(".wf-choice", { hasText: /^\s*On studio/ })
    .last()
    .locator("input")
    .check();
  await page.getByRole("button", { name: /^Save$/ }).click();
  await page.waitForLoadState("load");
  const started = await fetch(`${base}/api/v3/users/mara%2Ftern/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${seed.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      goal: { text: "Tidy the harbor notes" },
      runner: laptop.id,
    }),
  });
  const session = String(Reflect.get(Object(await started.json()), "id"));
  check("a start on her laptop is taken", started.ok, started.status);
  const job = Reflect.get(
    Object(await runner("/jobs/take", { wait: 0 })),
    "job",
  ) as unknown;
  await runner(`/jobs/${String(Reflect.get(Object(job), "id"))}/ack`, {
    ok: true,
    native_id: "n-1",
    workdir: "/tmp/tern",
  });
  await runner("/report", {
    sessions: [
      { session, agent: "mara/tern", state: "asleep", native_id: "n-1" },
    ],
    folders: [],
    disk_free: 100_000_000_000,
    budgets: true,
  });
  await page.goto(`${base}/agents/mara/tern?tab=sessions&where=1`);
  await any.locator("input").check();
  await four("asleep-choose");
  await page.getByRole("button", { name: /^Save$/ }).click();
  await page.waitForLoadState("load");
  await says(
    "it's chosen, and it says the agent still wakes on her laptop",
    /Runs in your codespaces\..*It's asleep on studio, and still wakes there\. To move it, stop it, then start it again\. Stop tern…/,
  );
  await four("asleep-still-there");
  await page.getByRole("link", { name: "Stop tern…" }).last().click();
  await page.waitForLoadState("load");
  await page.getByRole("button", { name: "Stop tern", exact: true }).click();
  await page.waitForLoadState("load");
  // Her laptop stops it, its work saved: until then its page doesn't offer to start it again.
  const stopping = Reflect.get(
    Object(await runner("/jobs/take", { wait: 0 })),
    "job",
  ) as unknown;
  check("her laptop is asked to stop it", stopping !== null, stopping);
  await runner(`/jobs/${String(Reflect.get(Object(stopping), "id"))}/ack`, {
    ok: true,
  });
  await runner("/report", {
    sessions: [],
    folders: [],
    disk_free: 100_000_000_000,
    budgets: true,
  });
  await page.goto(`${base}/agents/mara/tern`);
  await page
    .getByRole("button", { name: /^Start (?:it|tern) again/ })
    .first()
    .click();
  await page.waitForLoadState("load");
  await page.goto(`${base}/agents/mara/tern?tab=sessions`);
  const after = await main();
  check(
    "stopped and started, nothing holds it to her laptop",
    /Runs in your codespaces\./.test(after) && !/still wakes there/.test(after),
    after.slice(0, 900),
  );
  await four("asleep-moved");

  // 7. A codespace on a fork of her organization's repository runs its setup unasked. On a private one her agent made
  // for itself it's off, and the form says why before she makes it, until she gives somebody a role there (#883).
  const rest = async (
    method: string,
    path: string,
    body: object,
    token = seed.token,
  ): Promise<unknown> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.status);
    return r.status === 204 ? null : await r.json();
  };
  const setupOn = async (): Promise<boolean> =>
    await page.locator("[name=setup]").isChecked();
  await rest("POST", "/api/v3/repos/harbor/host/forks", { name: "host-fork" });
  await page.goto(`${base}/codespaces/new?repo=mara%2Fhost-fork&ref=main`);
  check("a fork of her organization's: its setup is on", await setupOn());
  const maker = await rest("POST", "/api/v3/user/agents", { name: "plover" });
  await rest(
    "POST",
    "/api/v3/user/repos",
    { name: "plover-notes", private: true, auto_init: true },
    String(Reflect.get(Object(maker), "token")),
  );
  const its = `${base}/codespaces/new?repo=mara%2Fplover-notes&ref=main`;
  await page.goto(its);
  check("one her agent made: its setup is off", !(await setupOn()));
  await says(
    "the form says why",
    /An agent of yours made mara\/plover-notes, and you haven't given anybody a role there yet\. They run only if you tick this\./,
  );
  await four("an-agents-own");
  await rest("PUT", "/api/v3/repos/mara/plover-notes/collaborators/ines", {
    permission: "pull",
  });
  await page.goto(its);
  check(
    "ines invited and not in yet: it's still the agent's own",
    !(await setupOn()),
  );
  await rest(
    "PUT",
    "/api/v3/repos/mara/plover-notes/collaborators/mara%2Ftern",
    { permission: "push" },
  );
  await page.goto(its);
  check("once somebody has a role there, it's on", await setupOn());
}
