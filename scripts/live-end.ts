// Ends what scripts/live.ts opened on a deployed githost: signs its browser out, and ends the token it made. live.ts
// starts this beside itself, says on stdin what it has opened as it opens it, a JSON line each, and closes stdin when
// it's done. Closing is also what happens when live.ts is killed or crashes, so the one path ends things either way.
// Nothing here is kept: the cookie and the token are only in the two processes' memory.
//
// It checks each: the ended cookie has to be asked to sign in, and the ended token refused. That takes up to a minute,
// which is how long githost may go on taking either (docs/api/auth.md). The exit code is 0 only when both were seen.
import { setGlobalProxyFromEnv } from "node:http";
import { createInterface } from "node:readline";
import { env } from "./env.ts";
import { failure, hide, hideProxies, maskOutput } from "./live-secrets.ts";

export type Opened =
  | { kind: "browser"; name: string; value: string }
  /** `note` is the token's own name, which finds its id. */
  | { kind: "token"; token: string; note: string };

/** How long an ended credential may go on working, and some. Its test waits less. */
const ENDS_MS = Number(env("LIVE_ENDS_MS") ?? 75_000);
const EVERY_MS = 3_000;

const wait = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));

async function ask(
  url: string,
  method: string,
  headers: Record<string, string>,
): Promise<Response> {
  for (let left = 3; ; left--) {
    try {
      const r = await fetch(url, {
        method,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
      if (r.status < 500 || left === 0) return r;
    } catch (error) {
      if (left === 0) throw error;
    }
    await wait(2_000);
  }
}

/** Whether `ended` comes true before a credential has to have stopped. */
async function seen(ended: () => Promise<boolean>): Promise<boolean> {
  for (const until = Date.now() + ENDS_MS; ; await wait(EVERY_MS)) {
    if (await ended()) return true;
    if (Date.now() > until) return false;
  }
}

async function signOut(
  origin: string,
  { name, value }: Extract<Opened, { kind: "browser" }>,
): Promise<boolean> {
  const cookie = `${name}=${value}`;
  const r = await ask(`${origin}/signin/out`, "POST", { cookie, origin });
  if (r.status >= 400)
    console.log(`live: sign-out answered ${String(r.status)}`);
  return await seen(async () => {
    const page = await ask(`${origin}/settings/profile`, "GET", { cookie });
    const to = page.headers.get("location") ?? "";
    return (
      page.status >= 300 &&
      page.status < 400 &&
      new URL(to, origin).pathname === "/signin"
    );
  });
}

async function endToken(
  origin: string,
  { token, note }: Extract<Opened, { kind: "token" }>,
): Promise<boolean> {
  const headers = { authorization: `Bearer ${token}` };
  const tokens = `${origin}/api/v3/user/tokens`;
  const list = await ask(tokens, "GET", headers);
  if (list.status !== 200) return list.status === 401;
  const mine = ((await list.json()) as { id: string | number; name: string }[])
    // The note is this run's own, so no other walk's token has it.
    .find((t) => t.name === note);
  if (mine === undefined) return false;
  const r = await ask(`${tokens}/${String(mine.id)}`, "DELETE", headers);
  if (r.status >= 400)
    console.log(`live: ending the token answered ${String(r.status)}`);
  return await seen(
    async () =>
      (await ask(`${origin}/api/v3/user`, "GET", headers)).status === 401,
  );
}

if (import.meta.main) {
  maskOutput();
  hideProxies();
  // Whoever read what this prints may have gone with live.ts.
  for (const stream of [process.stdout, process.stderr])
    stream.on("error", () => undefined);
  // A signal to the whole group is why live.ts is ending: this goes on.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => undefined);
  setGlobalProxyFromEnv();
  const origin = process.argv[2] ?? "";
  const opened: Opened[] = [];
  for await (const line of createInterface({ input: process.stdin })) {
    const one = JSON.parse(line) as Opened;
    hide(one.kind === "browser" ? one.value : one.token);
    opened.push(one);
  }
  let left = 0;
  // The browsers first: a token's end ends its browsers, and then nothing would show that signing out works.
  for (const one of [
    ...opened.filter((o) => o.kind === "browser"),
    ...opened.filter((o) => o.kind === "token"),
  ]) {
    const what =
      one.kind === "browser" ? "signed out" : "the token made for this ended";
    const started = Date.now();
    let ended = false;
    let why = "";
    try {
      ended =
        one.kind === "browser"
          ? await signOut(origin, one)
          : await endToken(origin, one);
    } catch (error) {
      why = `: ${failure(error)}`;
    }
    if (!ended) left++;
    const s = ((Date.now() - started) / 1000).toFixed(0);
    console.log(
      ended
        ? `ok   ${what}, and checked (${s} s)`
        : `FAIL NOT ${what}${why}. End it by hand: Settings › Sign-in methods lists browsers, Settings › Tokens tokens`,
    );
  }
  process.exitCode = left === 0 ? 0 : 1;
}
