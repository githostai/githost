// Whether transcripts from a person's own computer come to githost (githost/githost#241), walked on a
// served githost with githost's plugin's own sender (plugins/githost/hooks/register.ts: startHere,
// beginHere, Shipper) over the agent's MCP connection, signed in as mara on the seeded team
// (scripts/look.ts --walk). Nothing leaves before a yes; a session's page says where its conversation
// is and links to the computer's page; a no sends nothing; a yes sends what's said from then on, and
// what was said before it (under the no, or before any answer) stays on the computer, as the page says
// (githost/githost#479); and an agent outside the chain can't read them. Only made-up people and work.
//
// One thing stands in: the clock of the later session, which the sender reads to leave a session
// another process may still be sending alone for two minutes after its last use (BUSY_MS). The
// plugin's own test moves it the same way ("what an earlier session left goes from the next session").
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Shipper,
  beginHere,
  dock,
  startHere,
  type Host,
} from "../plugins/githost/hooks/register.ts";
import { session as agentSession } from "../plugins/githost/test/live.ts";
import type { Walk } from "./look.ts";

/** The computer's name as the plugin reads it: a long one, to see it at 390. */
const COMPUTER = "Mara's MacBook Pro, upstairs by the window";
/** Two pictures, a pixel each: one its agent looks at while the answer is no, and one after the yes. */
const UNDER_NO = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const AFTER_YES =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const sha256 = (base64: string): string =>
  createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex");

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(20_000);
  const main = (): Promise<string> => page.locator("main").innerText();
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
  const api = async (
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> =>
    fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  // mara's agent that works on her computer, and another of hers, outside its chain.
  const made = async (name: string): Promise<string> => {
    const r = await api(seed.token, "POST", "/api/v3/user/agents", { name });
    const body = (await r.json()) as { token?: unknown };
    check(
      `mara makes ${name}`,
      r.status === 201 && typeof body.token === "string",
      r.status,
    );
    return typeof body.token === "string" ? body.token : "";
  };
  const tidewater = await made("tidewater");
  const lantern = await made("lantern");
  const transcript = async (
    token: string,
    id: string,
  ): Promise<{ status: number; text: string }> => {
    // Every page of it: the API answers a page at a time, with Link: rel="next" while more is stored.
    let path = `/api/v3/users/mara/tidewater/sessions/${id}/transcript`;
    let text = "";
    for (;;) {
      const r = await api(token, "GET", path);
      if (r.status !== 200) return { status: r.status, text: "" };
      text += await r.text();
      const next = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get("link") ?? "");
      if (next?.[1] === undefined) return { status: 200, text };
      const url = new URL(next[1]);
      path = url.pathname + url.search;
    }
  };

  // The computer: one store for the plugin, as every session on a machine shares one.
  const dir = join(tmpdir(), `walk-transcripts-${String(Date.now())}`);
  mkdirSync(dir, { recursive: true });
  const kept = new Map<string, unknown>();
  const line = (text: string): string =>
    JSON.stringify({
      type: "user",
      timestamp: new Date().toISOString(),
      message: { content: [{ type: "text", text }] },
    }) + "\n";

  /** The computer's plugin is one from before a yes was named: it asks, and sends, without it. */
  let oldPlugin = false;
  /** A Claude Code session on the computer: its own conversation file, and the agent's MCP connection. */
  const open = async (name: string) => {
    const nativeId = crypto.randomUUID();
    const path = join(dir, `${nativeId}.jsonl`);
    const live = await agentSession(base, tidewater);
    const $: Host = {
      ...live.host,
      mcp: {
        ...live.host.mcp,
        call: (server, tool, args) =>
          live.host.mcp.call(
            server,
            tool,
            oldPlugin && args !== undefined && "yes" in args
              ? Object.fromEntries(
                  Object.entries(args).filter(([k]) => k !== "yes"),
                )
              : args,
          ),
      },
      fs: {
        ...live.host.fs,
        stat: async (p: string) => ({ size: statSync(p).size }),
        // Still for a while, as if each were written a minute ago.
        list: async (p: string) =>
          readdirSync(p).map((name) => ({
            name,
            size: statSync(join(p, name)).size,
            mtimeMs: Date.now() - 60_000,
          })),
        read: async (p: string, o: { offset?: number; length?: number }) => {
          const fd = openSync(p, "r");
          try {
            const buf = Buffer.alloc(o.length ?? statSync(p).size);
            const n = readSync(fd, buf, 0, buf.length, o.offset ?? 0);
            return { base64: buf.subarray(0, n).toString("base64") };
          } finally {
            closeSync(fd);
          }
        },
      },
      process: {
        run: async () => ({ exitCode: 0, stdout: COMPUTER + "\n" }),
      },
      session: {
        ...live.host.session,
        id: async () => nativeId,
        info: async () => ({ transcriptPath: path, dataRules: [] }),
        redact: async (t: string) => t,
      },
      env: { get: async (k: string) => (k === "HOME" ? dir : undefined) },
      store: {
        get: async (k: string) => kept.get(k),
        set: async (k: string, v: unknown) =>
          void kept.set(k, structuredClone(v)),
        delete: async (k: string) => void kept.delete(k),
        keys: async () => [...kept.keys()],
      },
    };
    const start = await startHere($);
    const s = await beginHere($, start);
    check(`${name} begins its run`, s !== undefined, start);
    if (s === undefined) throw new Error(`${name} didn't begin`);
    const say = async (text: string): Promise<void> => {
      // As the plugin's prompt.submit hook does, before Claude Code writes the prompt.
      await s.shipper.hear(s.id, true, new Promise(() => undefined));
      appendFileSync(path, line(text));
      await s.shipper.ship(s.id);
    };
    // The agent hands part of its job to a subagent, which answers; its call's id.
    const helped = async (text: string): Promise<string> => {
      const id = `toolu_${crypto.randomUUID()}`;
      const entry = (content: unknown): string =>
        JSON.stringify({
          type: "assistant",
          timestamp: new Date().toISOString(),
          message: { content: [content] },
        }) + "\n";
      appendFileSync(
        path,
        entry({ type: "tool_use", id, name: "Agent", input: { prompt: text } }),
      );
      const folder = join(dir, nativeId, "subagents");
      mkdirSync(folder, { recursive: true });
      const file = join(folder, `agent-${id}`);
      writeFileSync(
        `${file}.jsonl`,
        line(text) + entry({ type: "text", text }),
      );
      writeFileSync(
        `${file}.meta.json`,
        JSON.stringify({ toolUseId: id, finished: true }),
      );
      await s.shipper.ship(s.id);
      return id;
    };
    // The agent opens a picture with Read: its call, and what it's shown.
    const looks = async (media_type: string, data: string): Promise<void> => {
      const id = `toolu_${crypto.randomUUID()}`;
      const entry = (type: string, content: unknown): string =>
        JSON.stringify({
          type,
          timestamp: new Date().toISOString(),
          message: { content: [content] },
        }) + "\n";
      appendFileSync(
        path,
        entry("assistant", {
          type: "tool_use",
          id,
          name: "Read",
          input: { file_path: "/shot.png" },
        }) +
          entry("user", {
            type: "tool_result",
            tool_use_id: id,
            content: [
              { type: "image", source: { type: "base64", media_type, data } },
            ],
          }),
      );
      await s.shipper.ship(s.id);
    };
    return { $, s, say, helped, looks, close: () => live.client.close() };
  };

  // 1. Before any answer: nothing leaves.
  writeFileSync(join(dir, "README"), "the computer\n");
  const a = await open("the first session");
  await a.say("A: said before any answer");
  check(
    "before any answer, nothing is sent",
    (await transcript(seed.token, a.s.session)).text === "",
  );
  await a.s.shipper.ended(a.s.id);

  // Its session's page says where its conversation is, and links mara to the computer's page.
  await page.goto(`${base}/agents/mara/tidewater/sessions/${a.s.session}`);
  const said = await main();
  check(
    "its session says it's kept on the computer",
    said.includes(
      `Its conversation is kept on ${COMPUTER}, and none of it has been sent.`,
    ),
    said.slice(0, 1500),
  );
  check(
    "with nothing to delete, no Delete",
    !said.includes("Delete this transcript"),
  );
  await four("session-kept");
  await page
    .getByRole("link", { name: "Choose whether it comes to githost" })
    .click();
  await page.waitForLoadState();
  const asked = await main();
  check(
    "the computer's page asks",
    asked.includes(`Keep transcripts from ${COMPUTER} on githost?`),
    asked.slice(0, 600),
  );
  check(
    "and says a yes sends from then on, above the buttons",
    asked.includes("What's said from your yes on."),
  );
  check(
    "and that pictures go too, with nothing hidden in them",
    asked.includes("From your yes on, the pictures it looks at too") &&
      asked.includes("Nothing is hidden in a picture"),
  );
  check(
    "with earlier conversations a choice of their own, off at first",
    (await page
      .getByLabel("Also send earlier conversations still on this computer")
      .isChecked()) === false,
  );
  check(
    "and what a no does",
    asked.includes(
      "What's said while your answer is no stays on the computer, unless a later yes also sends earlier conversations.",
    ),
  );
  check(
    "and who reads them once the agent is given away",
    asked.includes("they read the conversations it starts afresh from then on"),
  );
  await four("computer-unasked");
  const computerPage = page.url();

  // Runners lists it, with its answer, and links back to it.
  await page.goto(`${base}/settings/runners`);
  const listed = await main();
  check(
    "Runners lists the computer, not chosen yet",
    listed.includes(COMPUTER) &&
      listed.includes("Not chosen yet: kept on the computer"),
    listed.slice(0, 1500),
  );
  await four("runners-computers");
  check(
    "its row links to the computer's page",
    (await page.getByRole("link", { name: COMPUTER }).getAttribute("href")) ===
      new URL(computerPage).pathname,
  );

  // An answer for a computer that isn't yours is the same 404 as reading it.
  const elsewhere = await page.request.post(
    `${base}/settings/runners/computers/not-yours`,
    { form: { answer: "githost" }, headers: { origin: base }, maxRedirects: 0 },
  );
  check(
    "answering for a computer that isn't yours is a 404",
    elsewhere.status() === 404,
    elsewhere.status(),
  );

  // 2. No: still nothing, from this session or the next.
  await page.goto(computerPage);
  await page.getByRole("button", { name: `Only on ${COMPUTER}` }).click();
  await page.waitForLoadState();
  check(
    "a no is saved",
    (await main()).includes(`Nothing more from ${COMPUTER} is sent.`),
  );
  await four("computer-no");

  // Taking the computer off the list is asked first, and Cancel leaves it there.
  await page.getByRole("link", { name: "Remove computer…" }).click();
  await page.getByRole("heading", { name: `Remove ${COMPUTER}?` }).waitFor();
  await four("computer-remove");
  await page.setViewportSize({ width: 390, height: 900 });
  check(
    "at 390 a long name wraps inside its button, and its button inside the card",
    await page.evaluate<boolean>(
      `[...document.querySelectorAll(".confirm-acts .btn, .tr-choose .btn")].every((b) => { const box = b.closest(".confirm, .tr-choose").getBoundingClientRect(); return b.getBoundingClientRect().right <= box.right && b.scrollWidth <= b.clientWidth; })`,
    ),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("link", { name: "Cancel" }).click();
  check(
    "Cancel leaves the computer on the list",
    (await main()).includes("Remove computer…"),
  );
  const b = await open("the next session");
  await b.say("B: said while the answer was no");
  await b.looks("image/gif", UNDER_NO);
  const helpedUnderNo = await b.helped("B: helped while the answer was no");
  check(
    "after a no, nothing is sent",
    (await transcript(seed.token, b.s.session)).text === "",
  );

  // A yes to the words alone, as every one given before the question named pictures and subagents
  // (githost/githost#764, #612): the page's old form didn't send them. The page offers them, and the offer adds them.
  const wordsOnly = await page.request.post(computerPage, {
    form: { answer: "githost" },
    headers: { origin: base },
  });
  check("a yes to the words alone is taken", wordsOnly.ok());
  await page.goto(computerPage);
  check(
    "it says pictures and subagents' work stay on the computer",
    (await main()).includes(
      "The pictures your agents look at, and what their subagents do, stay on the computer.",
    ),
  );
  await four("computer-words-only");
  // What a subagent does under that yes stays, and the conversation says so where it would be, with the way to
  // change it (githost/githost#612).
  await b.say("B: said under a yes to the words alone");
  await b.helped("B: helped under a yes to the words alone");
  await page.goto(`${base}/agents/mara/tidewater/sessions/${b.s.session}`);
  // Its script runs first: what's opened sooner opens with nothing asked.
  await page
    .locator("astro-island[ssr]:has(.tx-steps)")
    .waitFor({ state: "detached" });
  await page.locator(".tx-steps > details > summary").last().click();
  await page
    .locator(".tx-step > details > summary", {
      hasText: "B: helped under a yes to the words alone",
    })
    .click();
  const choose = page.getByRole("link", {
    name: "Choose whether subagents' work comes to githost",
  });
  await choose.waitFor();
  await four("session-subagent-stays");
  await choose.click();
  await page.waitForLoadState();
  check(
    "a subagent's work that stays says so on the spot, and links to the computer's page",
    page.url() === computerPage,
    page.url(),
  );
  await page
    .getByRole("button", { name: "Send pictures and subagents' work too" })
    .click();
  await page.waitForLoadState();
  check(
    "one press adds them, and the offer goes",
    (await main()).includes(
      `The pictures your agents look at on ${COMPUTER}, and what their subagents do, go to githost too from your next message on.`,
    ) &&
      (await page
        .getByRole("button", { name: "Send pictures and subagents' work too" })
        .count()) === 0,
  );
  // One given before it named subagents, but after pictures: only they're offered.
  await page.request.post(computerPage, {
    form: { answer: "githost", pictures: "1" },
    headers: { origin: base },
  });
  await page.goto(computerPage);
  check(
    "a yes that covers pictures is offered subagents' work alone",
    (await page
      .getByRole("button", { name: "Send subagents' work too" })
      .count()) === 1,
  );
  await four("computer-no-subagents");
  await page.getByRole("button", { name: `Only on ${COMPUTER}` }).click();
  await page.waitForLoadState();

  // 3. Yes: what's said from then on goes; what was said under the no, and the earlier session's, stay.
  await page.goto(computerPage);
  await page.getByRole("button", { name: "Keep them on githost" }).click();
  await page.waitForLoadState();
  check(
    "a yes is saved",
    (await main()).includes(
      `What your agents say on ${COMPUTER} from now on goes to githost. Earlier conversations stay on it.`,
    ),
  );
  check(
    "the answer in force is marked",
    (await page
      .getByRole("button", { name: "Keep them on githost" })
      .getAttribute("aria-pressed")) === "true",
  );
  await four("computer-yes");
  await b.say("B: said after the yes");
  await b.looks("image/png", AFTER_YES);
  const helpedAfterYes = await b.helped("B: helped after the yes");
  const bNow = await transcript(seed.token, b.s.session);
  check(
    "after a yes, what was said while it was no stays on the computer",
    !bNow.text.includes("B: said while the answer was no"),
    bNow,
  );
  check(
    "and what's said after it arrives, after the note that it began before",
    bNow.text.startsWith('{"type":"githost","kept":"before-yes"}\n') &&
      bNow.text.includes("B: said after the yes"),
    bNow,
  );
  // The picture it looked at after the yes is there to read, and the one from before it isn't.
  const picture = (token: string, data: string): Promise<Response> =>
    api(
      token,
      "GET",
      `/api/v3/users/mara/tidewater/sessions/${b.s.session}/transcript/pictures/${sha256(data)}`,
    );
  const sent = await picture(seed.token, AFTER_YES);
  check(
    "a picture it looked at after the yes is on githost, as it was",
    bNow.text.includes(sha256(AFTER_YES)) &&
      sent.status === 200 &&
      Buffer.from(await sent.arrayBuffer()).toString("base64") === AFTER_YES,
    sent.status,
  );
  check(
    "one it looked at while the answer was no isn't, nor its name",
    !bNow.text.includes(sha256(UNDER_NO)) &&
      (await picture(seed.token, UNDER_NO)).status === 404,
  );
  check(
    "and an agent outside its chain can't read it",
    (await picture(lantern, AFTER_YES)).status === 404,
  );
  // So is what a subagent did after the yes, and not what one did before it (githost/githost#612).
  const helper = (token: string, call: string): Promise<Response> =>
    api(
      token,
      "GET",
      `/api/v3/users/mara/tidewater/sessions/${b.s.session}/transcript/subagents/${call}`,
    );
  const did = await helper(seed.token, helpedAfterYes);
  check(
    "what a subagent did after the yes is on githost, and that it finished",
    did.status === 200 &&
      did.headers.get("x-githost-subagent-state") === "finished" &&
      (await did.text()).split("B: helped after the yes").length === 3,
    did.status,
  );
  check(
    "what one did while the answer was no isn't",
    (await helper(seed.token, helpedUnderNo)).status === 404,
  );
  check(
    "and an agent outside its chain can't read it",
    (await helper(lantern, helpedAfterYes)).status === 404,
  );
  const later = new Shipper({
    ...dock(b.$),
    now: () => Date.now() + 10 * 60_000,
  });
  await later.catchUp(b.s.id, b.s.who);
  const aNow = await transcript(seed.token, a.s.session);
  check(
    "and the earlier session's, said before any answer, stays too: its copy says only that",
    !aNow.text.includes("A: said before any answer") &&
      aNow.text === '{"type":"githost","kept":"before-yes"}\n',
    aNow,
  );

  // Only its chain reads them: another of mara's agents is outside it.
  check(
    "an agent outside its chain gets a 404",
    (await transcript(lantern, a.s.session)).status === 404,
  );
  check(
    "and the agent itself reads it",
    (await transcript(tidewater, a.s.session)).status === 200,
  );

  await page.goto(`${base}/agents/mara/tidewater/sessions/${b.s.session}`);
  await page.getByText("B: said after the yes").waitFor();
  await page.getByText("This conversation began earlier.").waitFor();
  await four("session-sent");

  // 4. Its own choice, on its page: only on the computer for tidewater alone, while the computer
  // says yes; then back to following the computer, which sends what waited.
  await page.goto(`${base}/agents/mara/tidewater`);
  const its = await main();
  check(
    "its page lists the computer under Its transcripts",
    its.includes("Its transcripts") &&
      its.includes(
        `From ${COMPUTER}: kept on githost, as you chose for that computer.`,
      ),
    its.slice(0, 2000),
  );
  await page
    .getByRole("link", {
      name: `Change where tidewater's transcripts from ${COMPUTER} go`,
    })
    .click();
  await page.waitForLoadState();
  await four("agent-transcripts-open");
  await page.getByLabel(`Only on ${COMPUTER}`).check();
  await page.getByRole("button", { name: "Save" }).click();
  await page.waitForLoadState();
  const own = await main();
  check(
    "its own no is saved and said",
    own.includes(
      `tidewater's transcripts from ${COMPUTER} now stay on that computer, whatever you choose for it.`,
    ) && own.includes("kept only on the computer, for tidewater alone."),
    own.slice(0, 2000),
  );
  await four("agent-transcripts-own");
  await b.say("B: said under its own no");
  check(
    "under its own no, nothing more is sent though the computer says yes",
    !(await transcript(seed.token, b.s.session)).text.includes(
      "under its own no",
    ),
  );
  await page
    .getByRole("link", {
      name: `Change where tidewater's transcripts from ${COMPUTER} go`,
    })
    .click();
  await page.waitForLoadState();
  await page.getByLabel(/Follow the computer/).check();
  await page.getByRole("button", { name: "Save" }).click();
  await page.waitForLoadState();
  const followed = await main();
  check(
    "following the computer again is saved and said",
    followed.includes("now follow what you choose for that computer.") &&
      followed.includes("kept on githost, as you chose for that computer."),
    followed.slice(0, 2000),
  );
  await b.say("B: said after following again");
  const bFollowed = await transcript(seed.token, b.s.session);
  check(
    "following the computer again, what was said under its own no stays on the computer",
    !bFollowed.text.includes("B: said under its own no") &&
      bFollowed.text.includes("B: said after following again"),
    bFollowed.text,
  );

  // The plugin there is too old: githost takes nothing from it, and the page says so and how to update it
  // (githost#752), until a new one sends.
  const old = "The rest of this conversation isn't here.";
  oldPlugin = true;
  await b.say("B: said on the old plugin");
  check(
    "from a plugin too old, nothing is taken",
    !(await transcript(seed.token, b.s.session)).text.includes(
      "on the old plugin",
    ),
  );
  await page.goto(`${base}/agents/mara/tidewater/sessions/${b.s.session}`);
  const stale = await main();
  check(
    "its page says why, and how to update it",
    stale.includes(old) &&
      stale.includes(
        `The githost plugin on ${COMPUTER} is too old to send it.`,
      ) &&
      stale.includes("claude plugin update githost@githost") &&
      !stale.includes("new words appear"),
    stale.slice(0, 2000),
  );
  await four("session-old-plugin");
  oldPlugin = false;
  await b.say("B: said on the new plugin");
  await page.reload();
  check(
    "from a new one it goes on, and the page says nothing of it",
    (await transcript(seed.token, b.s.session)).text.includes(
      "B: said on the new plugin",
    ) && !(await main()).includes(old),
  );

  // 5. No again, with the old plugin back: nothing more goes, what went stays, and nobody is told to
  // update a plugin for words they've chosen to keep.
  oldPlugin = true;
  await b.say("B: said on the old plugin again");
  await page.goto(`${base}/agents/mara/tidewater/sessions/${b.s.session}`);
  check(
    "an old plugin again, and the page says so again",
    (await main()).includes(old),
  );
  await page.goto(computerPage);
  await page.getByRole("button", { name: `Only on ${COMPUTER}` }).click();
  await page.waitForLoadState();
  await b.say("B: said after the second no");
  oldPlugin = false;
  await page.goto(`${base}/agents/mara/tidewater/sessions/${b.s.session}`);
  check(
    "after a no, the page doesn't ask for an update",
    !(await main()).includes(old),
  );
  const bAfter = await transcript(seed.token, b.s.session);
  check(
    "a second no sends nothing more",
    !bAfter.text.includes("after the second no"),
    bAfter.text,
  );
  check(
    "and what was sent stays",
    bAfter.text.includes("B: said after the yes"),
  );

  await a.close();
  await b.close();
}
