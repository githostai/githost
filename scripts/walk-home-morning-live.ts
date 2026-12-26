// Coming back to Home on a deployed githost, as a test account (githost#1084, githost#1088, githost#1089): a merged job that
// left something to do, a question answered while its agent's computer is off, one closed without an answer, and an agent
// that rests on their word behind 21 newer ones. The computer is made up and no model runs, so nobody pays for it.
//
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-home-morning-live.ts
//
// It takes about ten minutes, six of them githost's own wait before it says that a computer is offline. Everything it
// makes is named walk-home-…, and goes at the end.
import { randomBytes, randomUUID } from "node:crypto";
import type { LiveWalk } from "./live.ts";
import { sessionToken, tool, turn, type Team } from "./play-agent.ts";

export const minutes = 30;

const TAG = `walk-home-${Date.now().toString(36).slice(-5)}`;
const CHOIR = `${TAG}-choir`;
const LEAD = `${TAG}-lead`;
const COMPUTER = `${TAG}-desk`;
const FIRST = "Print the seat list for the door";
const THEN = "Tell the neighbors that seats can be reserved";
const NEWER = 21;

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const nap = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(45_000);
  const must = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await api(method, path, body);
    if (r.status >= 300)
      throw new Error(`${method} ${path}: ${String(r.status)}`);
    return r.body;
  };
  const main = page.locator("main");
  const words = async (): Promise<string> => flat(await main.innerText());
  const line = async (): Promise<string> =>
    flat(await page.locator("main h1").first().innerText());
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(400);
        const over = await page.evaluate<number>(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, over <= 0, over);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
  };
  /** Home again until it says so, as word reaches it a moment later. */
  const until = async (
    what: string,
    ok: (main: string) => boolean,
    tries = 40,
  ): Promise<void> => {
    let said = "";
    let came = false;
    for (let i = 0; i < tries && !came; i++) {
      if (i > 0) await nap(2_000);
      await page.goto(`${base}/`);
      said = await words();
      came = ok(said);
    }
    check(what, came, said);
  };

  const me = String(field(await must("GET", "/user"), "login"));
  const repo = `${me}/${TAG}`;
  const agents: string[] = [];
  /** An agent of theirs, with a token to play it by. */
  const make = async (name: string): Promise<string> => {
    const made = await must("POST", "/user/agents", {
      name,
      repositories: [repo],
      role: "write",
    });
    agents.push(name);
    return String(field(made, "token"));
  };
  const computer = async (
    path: string,
    body: unknown,
    token?: string,
    method = "POST",
  ): Promise<unknown> => {
    const r = await fetch(`${base}/api/runner${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      ...(method === "DELETE" ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${String(r.status)}`);
    return text === "" ? undefined : JSON.parse(text);
  };

  let runner: string | undefined;
  let socket: WebSocket | undefined;
  let pinging: ReturnType<typeof setInterval> | undefined;
  const sessions: Record<string, string> = {};
  let made = false;
  try {
    step("makes a repository and an agent");
    // Making this account's token leaves it a notice.
    await must("PUT", "/notifications", {});
    await must("POST", "/user/repos", {
      name: TAG,
      private: true,
      auto_init: true,
    });
    made = true;
    const playing: Team = { base, runner: "", sessions: {} };
    const choir = await make(CHOIR);
    await must("PUT", `/users/${me}/${CHOIR}/goal`, {
      sentence: "Neighbors can reserve a seat",
    });
    await until("the new agent is on Home", (m) => m.includes(CHOIR));
    const told = await words();
    check(
      "one that was just told isn't asked about again",
      !told.includes("Say what it should do"),
      told,
    );
    await four("told");

    step("merges what it made, which leaves two things to do");
    await tool(playing, choir, "commit_files", {
      repo,
      branch: "seats",
      from: "main",
      message: "Add the seats",
      edits: [{ path: "seats.md", base: null, content: "120 seats.\n" }],
    });
    const opened = await tool(playing, choir, "open_pull_request", {
      repo,
      head: "seats",
      base: "main",
      title: "A page where neighbors reserve seats",
      body: "120 seats, and names stay private.",
      after_merge: [FIRST, THEN],
    });
    const n = String(opened["number"]);
    await tool(playing, choir, "goal_done", {
      evidence: [{ kind: "pull_request", ref: `${repo}#${n}` }],
    });
    await page.goto(`${base}/${repo}/pull/${n}`);
    await page.locator("#merge .btn-merge").click();
    await page.locator(".merge-box.merged").waitFor();
    await until(
      "what the merge left is on Home",
      (m) => m.includes("Still yours to do") && m.includes(FIRST),
    );
    console.log(`line after the merge: ${await line()}`);
    check(
      "the first line says that it finished and left something to do",
      (await line()).includes("finished, and left you something to do."),
      await line(),
    );
    await four("left");

    step("ticks the first where it stands");
    const row = main.locator(".hl-agent", { hasText: "Still yours to do" });
    await row.locator(".asks-t").first().click();
    await row.locator('button.asks-b[value^="off:"]').first().waitFor();
    await shot("ticked", true);
    await until(
      "the second is there next time, alone",
      (m) => m.includes(THEN) && !m.includes(FIRST),
    );

    step("adds a made-up computer");
    const code = await must("POST", "/user/runners/joins", {});
    const secret = randomBytes(32).toString("hex");
    const offer = await computer("/join", {
      code: field(code, "code"),
      secret,
      name: COMPUTER,
      system: "macOS 26",
      capacity: 4,
    });
    const joining = { join: field(offer, "join"), secret };
    await computer("/join/answer", { ...joining, yes: true });
    await must("POST", `/user/runners/joins/${String(field(code, "id"))}/add`, {
      words: field(offer, "words"),
    });
    const got = await computer("/join/collect", joining);
    const credential = String(field(got, "token"));
    runner = credential;
    const team: Team = { base, runner: credential, sessions };
    const report = (): Promise<unknown> =>
      computer(
        "/report",
        {
          sessions: Object.entries(sessions).map(([name, session]) => ({
            session,
            agent: `${me}/${name}`,
            state: "running",
          })),
          folders: [],
          disk_free: 182_400_000_000,
          budgets: true,
          claude_signed_in: true,
        },
        credential,
      );
    const taken = new Set<string>();
    const take = async (job: unknown): Promise<void> => {
      const id = String(field(job, "id"));
      if (taken.has(id)) return;
      taken.add(id);
      const name = String(field(field(job, "agent"), "login")).replace(
        /^.*\//,
        "",
      );
      const starts = ["start", "resume", "fresh"].includes(
        String(field(job, "kind")),
      );
      await computer(
        `/jobs/${id}/ack`,
        starts
          ? { ok: true, native_id: randomUUID(), workdir: `/agents/${name}` }
          : { ok: true, kept: [] },
        credential,
      );
      const session = field(job, "session");
      if (starts && typeof session === "string") sessions[name] = session;
    };
    const connect = async (): Promise<void> => {
      const ws = new WebSocket(
        `${base.replace(/^http/, "ws")}/api/runner/channel`,
        { headers: { authorization: `Bearer ${credential}` } },
      );
      socket = ws;
      ws.addEventListener("message", (e) => {
        const said = String(e.data);
        if (said === "pong") return;
        const frame: unknown = JSON.parse(said);
        const doing =
          field(frame, "kind") === "job"
            ? take(field(frame, "job"))
            : field(frame, "kind") === "report"
              ? report()
              : undefined;
        doing?.catch(() => {
          console.log("the made-up computer: an answer failed");
        });
      });
      await new Promise<void>((done, fail) => {
        ws.addEventListener("open", () => done());
        ws.addEventListener("error", () => fail(new Error("no socket")));
      });
      clearInterval(pinging);
      pinging = setInterval(() => {
        if (ws.readyState === 1) ws.send("ping");
      }, 60_000);
    };
    await report();
    await connect();

    /** Starts one there, and answers its token once it's up. */
    const start = async (name: string): Promise<string> => {
      await must("POST", `/users/${me}%2F${name}/sessions`, {
        runner: field(got, "id"),
        message: "See to the poster.",
      });
      for (let i = 0; i < 60 && sessions[name] === undefined; i++)
        await nap(1_000);
      check(`${name} has started on the computer`, name in sessions);
      const token = await sessionToken(team, name);
      await turn(team, token, name, "working");
      return token;
    };
    /** Opens an issue as the agent, asks its person there, and ends its turn. */
    const ask = async (
      token: string,
      title: string,
      question: string,
    ): Promise<number> => {
      const session = sessions[CHOIR] ?? "";
      const issue = await tool(team, token, "open_issue", {
        session,
        repo,
        title,
        markdown: "The hall's door has room for one.",
      });
      await tool(team, token, "comment", {
        session,
        repo,
        number: issue["number"],
        markdown: question,
        asks: true,
      });
      await turn(team, token, CHOIR, "over");
      return Number(issue["number"]);
    };

    step("the agent asks something, and its computer goes off");
    await must("PUT", `/users/${me}/${CHOIR}/goal`, {
      sentence: "The hall's door has a poster",
    });
    const live = await start(CHOIR);
    await ask(
      live,
      "A poster for the door",
      `@${me} The poster is nearly ready.\n\nShall it have the prices?\n\n1. Yes, all of them\n2. Only the children's\n\nAnd shall it say the date?`,
    );
    await until("its question is on Home", (m) => m.includes("Answer there"));
    const both = await words();
    check(
      "Home quotes both of the questions its comment asks",
      both.includes("Shall it have the prices? … And shall it say the date?"),
      both.slice(0, 600),
    );
    await four("asked");
    clearInterval(pinging);
    socket?.close();
    const offAt = Date.now();
    // Longer than repo's link-actor.ts GRACE_MS.
    await nap(5.5 * 60_000);

    step("answers it");
    await page.goto(`${base}/`);
    await page.getByRole("link", { name: /^Answer there/ }).click();
    await page.locator(".answer-to").first().waitFor();
    // Right above the box, the question isn't repeated in it: scripts/walk-waiting.ts has one that's further up.
    const asked = await words();
    check(
      "the question and its choices are above the box",
      asked.includes("Shall it have the prices?") &&
        asked.includes("Only the children's"),
      asked.slice(0, 600),
    );
    await four("the-box");
    await page.locator("#comment-body").fill("Yes, all of them.");
    await page
      .locator(".composer-actions")
      .getByRole("button", { name: "Answer" })
      .click();
    await page.getByText("Yes, all of them.").last().waitFor();
    const unread = main.locator(".heard-not").last();
    await unread
      .getByText("is offline")
      .waitFor()
      .catch(() => undefined);
    const why = flat(await unread.innerText());
    check(
      "the issue says that its computer is off, and what gets it going",
      why.endsWith(
        `hasn't read it yet. Its computer, ${COMPUTER}, is offline. Once it's on and connected, ${CHOIR} goes on.`,
      ),
      why,
    );
    await four("the-issue-says-why");
    await page.locator("#comment-body").fill("And the door's number.");
    await nap(3_000);
    const composer = flat(
      await page
        .locator("form", { has: page.locator("#comment-body") })
        .innerText(),
    );
    console.log(`the box, writing again: ${composer}`);
    await four("writing-again");
    await page.locator("#comment-body").fill("");
    await page.goto(`${base}/`);
    console.log(`line right after: ${await line()}`);
    console.log(`Home right after: ${await words()}`);
    await four("answered");
    await until(
      "Home says that it goes on once its computer is back",
      (m) => m.includes(`goes on once its computer, ${COMPUTER}, is back`),
      60,
    );
    console.log(
      `said ${String(Math.round((Date.now() - offAt) / 1000))} s after it went off: ${await line()}`,
    );
    await four("computer-off");
    await page.goto(`${base}/agents/${me}/${CHOIR}`);
    check(
      "its own page says the same",
      (await words()).includes("is back"),
      (await words()).slice(0, 600),
    );
    await four("computer-off-its-page");

    step("the computer is back");
    await connect();
    await report();
    await until(
      "Home no longer says that its computer is away",
      (m) => !m.includes("is back"),
    );
    console.log(`line once it's back: ${await line()}`);
    await four("computer-back");

    step("closes a question without an answer");
    const again = await sessionToken(team, CHOIR);
    // What it was sent so far is taken in.
    const heard = async (): Promise<string> => {
      let all = "";
      for (let i = 0; i < 8; i++) {
        const said = await tool(team, again, "take_delivery", {
          wait: 5,
          questions: true,
        });
        const id = field(said["delivery"], "id");
        if (id === undefined) break;
        all += JSON.stringify(said["delivery"]);
        await tool(team, again, "ack_delivery", { id });
      }
      return all;
    };
    await computer(
      `/sessions/${sessions[CHOIR] ?? ""}/state`,
      { state: "running" },
      credential,
    );
    await turn(team, again, CHOIR, "working");
    const first = await heard();
    check(
      "it's handed the answer",
      first.includes("Yes, all of them."),
      first.slice(0, 400),
    );
    const second = await ask(
      again,
      "A second poster",
      `@${me} Shall the back door have one too?`,
    );
    await page.goto(`${base}/${repo}/issues/${String(second)}`);
    await page.getByRole("button", { name: "Close as not planned" }).click();
    await page.getByRole("button", { name: "Reopen issue" }).waitFor();
    await shot("closed-without-an-answer", true);
    const after = await heard();
    check(
      "it's told that this was no answer",
      after.includes("closed_without_answer"),
      after.slice(0, 600),
    );
    await page.goto(`${base}/`);
    console.log(`Home after closing it: ${await words()}`);

    step("an agent rests on their word, and 21 newer ones speak");
    await make(LEAD);
    await must("PUT", `/users/${me}/${LEAD}/goal`, {
      sentence: "Everybody has the program in time",
    });
    const lead = await start(LEAD);
    const goal = field(
      await must("GET", `/users/${me}%2F${LEAD}/goal`),
      "goal",
    );
    const rests = async (): Promise<void> => {
      await turn(team, lead, LEAD, "working");
      await turn(team, lead, LEAD, "over");
      await tool(team, lead, "turn_rest", {
        version: field(goal, "version"),
        as: "idle",
      });
      await nap(3_000);
    };
    await rests();
    await page.goto(`${base}/agents/${me}/${LEAD}`);
    await page
      .locator("#write-text")
      .fill("I'll send you the list tomorrow morning.");
    await page.getByRole("button", { name: "Send" }).click();
    await nap(4_000);
    await rests();
    const wrote = `Write to ${LEAD}`;
    await until("its row says that they wrote to it", (m) => m.includes(wrote));
    console.log(`line while one rests on their word: ${await line()}`);
    for (let i = 1; i <= NEWER; i++) {
      const token = await make(`${TAG}-buoy-${String(i)}`);
      await tool(playing, token, "status", {
        text: `Buoy ${String(i)} is on its chart.`,
      });
    }
    await until("the newest is on Home", (m) =>
      m.includes(`Buoy ${String(NEWER)} is`),
    );
    check(
      "and the one that rests on their word keeps its place",
      (await words()).includes(wrote),
      await words(),
    );
    await four("many");
  } finally {
    step("takes away what was made");
    clearInterval(pinging);
    for (const name of agents) {
      const r = await api("POST", `/users/${me}/${name}/retire`);
      if (r.status >= 300) check(`${name} is retired`, false, r.status);
    }
    if (made)
      check(
        "the repository is deleted",
        (await api("DELETE", `/repos/${repo}`)).status < 300,
      );
    // The computer does what it was told as they were retired, and then it goes.
    if (runner !== undefined) {
      await nap(10_000);
      socket?.close();
      await computer("", undefined, runner, "DELETE");
    }
  }
}
