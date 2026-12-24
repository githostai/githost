// Somebody adds a real computer to a deployed githost, names it as they add it, renames it afterward and removes it
// (githost#928); then does the same for one an agent is used on without githost-runner.
//
//   WALK_CONTAINER=<a running container with githost-runner in it> GITHOST_WALK_TOKEN="$(cat <file>)" \
//     node scripts/live.ts --stand-in <login> scripts/walk-computer-name-live.ts
//
// The first is githost-runner's own join in that container. The second is the one call githost's Claude Code plugin makes
// as a window opens, made here for an agent of the walk's own, so no Claude Code and no model runs. Both computers, and
// the agent, are gone at the end. WALK_FROM=added goes on with one a stopped walk had added. The code, and an agent's token, are never printed or in a picture.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { LiveWalk } from "./live.ts";

const CONTAINER = process.env.WALK_CONTAINER ?? "";
const HOSTNAME = "walk-61-pier";
const FIRST = "Boat shed (walk-61)";
const SECOND = "Harbor office (walk-61)";
const USED = "walk-61-window";
const field = (body: unknown, key: string): string =>
  String(Reflect.get(Object(body), key));
const quoted = (s: string): string => s.replace(/[()]/g, "\\$&");

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, api, shot } = w;
  page.setDefaultTimeout(30_000);
  const main = page.locator("main");
  const text = async (): Promise<string> =>
    (await main.innerText()).replace(/\s+/g, " ");
  const says = async (what: string, re: RegExp): Promise<void> => {
    const t = await text();
    check(what, re.test(t), re.test(t) ? undefined : t.slice(0, 700));
  };
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = Number(
          await page.evaluate(
            "document.documentElement.scrollWidth - innerWidth",
          ),
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const list = "/settings/runners";
  const remove = async (path: string, name: string): Promise<void> => {
    await page.goto(`${base}${path}?confirm=remove`);
    await main
      .getByRole("button", { name: `Remove ${name}`, exact: true })
      .click();
    await page.waitForURL((u) => u.pathname === list);
    await says(
      `${name} is off the account`,
      new RegExp(`${quoted(name)}.*(removed|off)`, "i"),
    );
  };

  let runner: string | undefined;
  let runnerName = `“${FIRST}”`;
  let used: string | undefined;
  let usedName = USED;
  let agent: string | undefined;
  const login = field((await api("GET", "/user")).body, "login");
  try {
    if (process.env.WALK_FROM !== "added") {
      step("adds a computer with a code");
      await page.goto(base + list);
      await main.getByRole("button", { name: /^Add a computer$/ }).click();
      await page.waitForSelector("#join-command");
      const code = /([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/.exec(
        await page.locator("#join-command").innerText(),
      )?.[1];
      if (code === undefined) {
        check("a code is shown", false);
        return;
      }
      let said = "";
      const join = spawn("docker", [
        "exec",
        "-i",
        CONTAINER,
        "sh",
        "-c",
        'read -r code; yes | "$HOME/.local/bin/githost-runner" join "$code"',
      ]);
      join.stdout.on("data", (d: Buffer) => (said += d.toString()));
      join.stderr.on("data", (d: Buffer) => (said += d.toString()));
      join.stdin.write(`${code}\n`);
      join.stdin.end();
      await page.getByRole("link", { name: /^I've run the command$/ }).click();
      let words: string | undefined;
      for (let i = 0; i < 30 && words === undefined; i += 1) {
        await page.waitForTimeout(1000);
        words = /Its three words are: ([a-z]+ [a-z]+ [a-z]+)/.exec(said)?.[1];
      }
      check("the computer shows its three words", words !== undefined);
      if (words === undefined) return;

      step("names it as it's added");
      const naming = page.locator("#jc-name");
      await naming.waitFor();
      check(
        "the field holds the name it calls itself",
        (await naming.inputValue()) === HOSTNAME,
        await naming.inputValue(),
      );
      // Not in a picture: the page says where the computer answered from, which is whoever walks this.
      const typed = page.locator("#jc-typed");
      if ((await typed.count()) > 0) await typed.fill(words);
      await naming.fill(FIRST);
      await main.getByRole("button", { name: "Add this computer" }).click();
      // githost-runner goes on running there once it has joined.
      await main.getByRole("link", { name: `Open ${FIRST}` }).waitFor();
      await says("the page says it's added", new RegExp(quoted(FIRST)));
      join.kill();
    }
    step("opens its page");
    await page.goto(base + list);
    const row = main.getByRole("link", { name: FIRST });
    check(
      "the list has it, just after",
      (await row.count()) > 0,
      (await text()).slice(400, 1000),
    );
    for (let i = 0; i < 15 && (await row.count()) === 0; i += 1) {
      await page.waitForTimeout(1000);
      await page.reload();
    }
    await row.first().click();
    await page.waitForURL(/\/settings\/runners\/[^/]+$/);
    runner = new URL(page.url()).pathname;
    await says(
      "its page has both names",
      new RegExp(`${quoted(FIRST)}.*${HOSTNAME}`),
    );
    await four("named");

    step("renames it");
    await page.getByRole("link", { name: "Rename" }).first().click();
    await page.fill("#rv-name", SECOND);
    await main.getByRole("button", { name: "Save name" }).click();
    await page.waitForURL(/done=/);
    runnerName = `“${SECOND}”`;
    await says("it goes by the new name", new RegExp(quoted(SECOND)));
    await four("renamed");
    await page.goto(base + list);
    await says("and so does the list", new RegExp(quoted(SECOND)));

    step("a computer used without githost-runner");
    const made = await api("POST", "/user/agents", {
      name: `walk-61-${Date.now().toString(36)}`,
    });
    check("an agent is made", made.status === 201, made.status);
    if (made.status !== 201) return;
    agent = field(made.body, "login");
    const began = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${field(made.body, "token")}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "begin_session",
          arguments: {
            native_id: randomUUID(),
            machine_id: randomUUID(),
            machine_name: USED,
          },
        },
      }),
    });
    check("its window is open there", began.ok, began.status);
    await began.text();
    await page.goto(base + list);
    await main.getByRole("link", { name: USED }).first().click();
    await page.waitForURL(/\/computers\//);
    used = new URL(page.url()).pathname;
    await says("it asks whether it's theirs", /yours\?/);
    await four("used");
    await page.getByRole("link", { name: "Rename" }).first().click();
    await page.fill("#tr-name", "Not mine, I think");
    await main.getByRole("button", { name: "Save name" }).click();
    await page.waitForURL(/done=/);
    usedName = "“Not mine, I think”";
    await says(
      "it goes by the name they gave, in quotation marks",
      /called “Not mine, I think” on githost.*calls itself walk-61-window/,
    );
    await four("used-renamed");
    await page.goto(base + list);
    await four("list");
    await page.goto(`${base}/settings/security-log`);
    await says("the log has the rename", new RegExp(quoted(SECOND)));
    await shot("log-1440-light");
  } finally {
    step("removes what it made");
    if (used !== undefined) await remove(used, usedName);
    if (runner !== undefined) await remove(runner, runnerName);
    if (agent !== undefined) {
      const gone = await api(
        "DELETE",
        `/user/agents/${encodeURIComponent(agent)}`,
      );
      check(`${login}'s agent is revoked`, gone.status === 200, gone.status);
    }
  }
}
