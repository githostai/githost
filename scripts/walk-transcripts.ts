// Whether transcripts from a person's own computer come to githost (githost/githost#241), walked on a
// served githost with githost's plugin's own sender (plugins/githost/hooks/register.ts: startHere,
// beginHere, Shipper) over the agent's MCP connection, signed in as mara on the seeded team
// (scripts/look.ts --walk). Nothing leaves before a yes; a session's page says where its conversation
// is and links to the computer's page; a no sends nothing; a yes sends the conversations kept on the
// computer, including what was said while the answer was no, as the page says; and an agent outside the
// chain can't read them. Only made-up people and work.
//
// One thing stands in: the clock of the later session, which the sender reads to leave a session
// another process may still be sending alone for two minutes after its last use (BUSY_MS). The
// plugin's own test moves it the same way ("what an earlier session left goes from the next session").
import {
  mkdirSync,
  openSync,
  readSync,
  statSync,
  writeFileSync,
  appendFileSync,
  closeSync,
} from "node:fs";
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
const COMPUTER = "Mara’s MacBook Pro, upstairs by the window";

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
    const r = await api(
      token,
      "GET",
      `/api/v3/users/mara/tidewater/sessions/${id}/transcript`,
    );
    return { status: r.status, text: r.status === 200 ? await r.text() : "" };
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

  /** A Claude Code session on the computer: its own conversation file, and the agent's MCP connection. */
  const open = async (name: string) => {
    const nativeId = crypto.randomUUID();
    const path = join(dir, `${nativeId}.jsonl`);
    const live = await agentSession(base, tidewater);
    const $: Host = {
      ...live.host,
      fs: {
        ...live.host.fs,
        stat: async (p: string) => ({ size: statSync(p).size }),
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
      appendFileSync(path, line(text));
      await s.shipper.ship(s.id);
    };
    return { $, s, say, close: () => live.client.close() };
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
    "and says a yes reaches back, above the buttons",
    asked.includes("including any from while your answer was no"),
  );
  check(
    "and what a no does",
    asked.includes("a later yes sends what was kept here in the meantime"),
  );
  check(
    "and who reads them once the agent is given away",
    asked.includes("they read the conversations it starts afresh from then on"),
  );
  await four("computer-unasked");
  const computerPage = page.url();

  // Where agents run lists it, with its answer, and links back to it.
  await page.goto(`${base}/settings/runners`);
  const listed = await main();
  check(
    "Where agents run lists the computer, not chosen yet",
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
  const b = await open("the next session");
  await b.say("B: said while the answer was no");
  check(
    "after a no, nothing is sent",
    (await transcript(seed.token, b.s.session)).text === "",
  );

  // 3. Yes: what was said while it was no goes, and so does the earlier session's.
  await page.goto(computerPage);
  await page.getByRole("button", { name: "Keep them on githost" }).click();
  await page.waitForLoadState();
  check(
    "a yes is saved",
    (await main()).includes(
      `Transcripts from ${COMPUTER} go to githost, including the earlier ones kept on it.`,
    ),
  );
  check(
    "the answer in force is marked",
    (await page
      .getByRole("button", { name: "Keep them on githost" })
      .getAttribute("aria-pressed")) === "true",
  );
  await four("computer-yes");
  await b.s.shipper.ship(b.s.id);
  const bNow = await transcript(seed.token, b.s.session);
  check(
    "after a yes, what was said while it was no arrives",
    bNow.text.includes("B: said while the answer was no"),
    bNow,
  );
  const later = new Shipper({
    ...dock(b.$),
    now: () => Date.now() + 10 * 60_000,
  });
  await later.catchUp(b.s.id, b.s.who);
  const aNow = await transcript(seed.token, a.s.session);
  check(
    "and the earlier session's, said before any answer",
    aNow.text.includes("A: said before any answer"),
    aNow,
  );
  check(
    "and nothing but what was said",
    aNow.text.trim().split("\n").length === 1,
    aNow.text,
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
  await page.getByText("B: said while the answer was no").waitFor();
  await four("session-sent");

  // 4. No again: nothing more goes, and what went stays.
  await page.goto(computerPage);
  await page.getByRole("button", { name: `Only on ${COMPUTER}` }).click();
  await page.waitForLoadState();
  await b.say("B: said after the second no");
  const bAfter = await transcript(seed.token, b.s.session);
  check(
    "a second no sends nothing more",
    !bAfter.text.includes("after the second no"),
    bAfter.text,
  );
  check(
    "and what was sent stays",
    bAfter.text.includes("B: said while the answer was no"),
  );

  await a.close();
  await b.close();
}
