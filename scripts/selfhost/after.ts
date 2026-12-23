// What the logs say once a deploy is up: `node scripts/selfhost/after.ts --host <hostname> --prefix <name> --since <ISO time>`.
//
// For each Worker: the version that serves and the commit it came from, when an earlier version last answered (a
// Durable Object keeps its old code for some minutes), and its errors since, alike ones counted together. Look right
// after a deploy, half an hour on, and a few hours on: a fault can wait for somebody to use the part that changed.
//
// It only reads, through cf as a deploy does. Cloudflare answers few log searches at once, so it asks one at a time,
// and a search it couldn't make is said as "not checked", never as nothing found. Errors with what somebody typed or
// an id in them print with the ids taken out; the rest is the log's own words, so read them before you paste them.
import { parseArgs } from "node:util";
import { WORKERS } from "../../config/workers.ts";
import { jsonOf, realCf, said } from "./cf.ts";
import { validHost } from "./config.ts";
import { isLive, readServing } from "./serving.ts";
import { zoneOf, type Zone } from "./zone.ts";

/** One line of a Worker's log, as Cloudflare's search answers it: what this reads of it. */
export interface LogLine {
  readonly timestamp: number;
  readonly $metadata?: { readonly error?: string; readonly message?: string };
  readonly $workers?: { readonly scriptVersion?: { readonly id?: string } };
}

export interface Alike {
  readonly text: string;
  readonly count: number;
  readonly first: number;
  readonly last: number;
}

/** What an error says, and where from, without what makes each one different: ids and numbers. */
const plain = (l: LogLine): string =>
  (l.$metadata?.error ?? l.$metadata?.message ?? "(no words)")
    .split("\n")
    .map((line) => line.trim())
    .slice(0, 2)
    .join(" ")
    .replace(/[0-9a-f]{8,}|\d+/g, "#")
    .slice(0, 200);

/** Lines that say the same, together: the most frequent first. */
export function alike(lines: readonly LogLine[]): Alike[] {
  const by = new Map<string, number[]>();
  for (const l of lines) {
    const text = plain(l);
    by.set(text, [...(by.get(text) ?? []), l.timestamp]);
  }
  return [...by]
    .map(([text, at]) => ({
      text,
      count: at.length,
      first: Math.min(...at),
      last: Math.max(...at),
    }))
    .sort((a, b) =>
      b.count === a.count ? a.first - b.first : b.count - a.count,
    );
}

/** The most lines one search gives: more than that, and what's counted is the newest of them. */
const MOST = 2000;

if (import.meta.main) {
  const { values: flags } = parseArgs({
    options: {
      host: { type: "string", default: "" },
      prefix: { type: "string", default: "" },
      since: { type: "string", default: "" },
    },
  });
  const since = Date.parse(flags.since);
  if (!validHost(flags.host) || flags.prefix === "" || Number.isNaN(since))
    throw new Error("--host <hostname> --prefix <name> --since <ISO time>");
  const cf = realCf();
  const zone = await zoneOf(flags.host, async (name) =>
    jsonOf<Zone[]>(
      await cf.run(["zones", "list", "--name", name]),
      "cf zones list",
    ),
  );
  if (zone === undefined) throw new Error(`no zone holds ${flags.host}`);
  cf.setAccount(zone.account.id);

  /** A Worker's lines since the deploy that `filter` picks, newest first. Undefined when it couldn't ask. */
  const search = async (
    worker: string,
    filter: { key: string; operation: string; value?: string },
    limit: number,
  ): Promise<LogLine[] | undefined> => {
    const body = {
      queryId: "after-deploy",
      timeframe: { from: since, to: Date.now() },
      view: "events",
      limit,
      parameters: {
        datasets: ["cloudflare-workers"],
        filterCombination: "and",
        filters: [
          {
            key: "$workers.scriptName",
            operation: "eq",
            type: "string",
            value: worker,
          },
          { type: "string", ...filter },
        ],
      },
    };
    const args = ["o11y", "telemetry", "query", "--body", JSON.stringify(body)];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await cf.run(args);
      if (r.code === 0)
        return (
          jsonOf<{ events?: { events?: LogLine[] } }>(r, "the log search")
            .events?.events ?? []
        );
      if (attempt === 3) console.error(`  ${said(r).slice(0, 200)}`);
      else await new Promise((done) => setTimeout(done, attempt * 5_000));
    }
    return undefined;
  };

  const time = (ms: number): string => new Date(ms).toLocaleTimeString();
  let unchecked = 0;
  for (const { role } of WORKERS) {
    const worker = `${flags.prefix}-${role}`;
    // An instance needn't have every Worker: one only for something it hasn't turned on, say.
    if (!(await isLive((args) => cf.run(args), worker))) continue;
    const { versions } = await readServing((args) => cf.run(args), worker);
    const live = versions.filter((v) => v.percentage > 0);
    if (live.length === 0) continue;
    console.log(
      `\n${worker}: ${live.map((v) => `${v.id.slice(0, 8)} from ${v.tag ?? "no commit"}${v.percentage === 100 ? "" : `, ${String(v.percentage)}%`}`).join(" and ")}`,
    );
    const old = await search(
      worker,
      {
        key: "$workers.scriptVersion.id",
        operation: "neq",
        value: live[0]?.id ?? "",
      },
      1,
    );
    const errors = await search(
      worker,
      { key: "$metadata.error", operation: "exists" },
      MOST,
    );
    if (old === undefined || errors === undefined) unchecked++;
    console.log(
      old === undefined
        ? "  an earlier version's last answer: not checked"
        : `  an earlier version last answered: ${old[0] === undefined ? "not since then" : time(old[0].timestamp)}`,
    );
    if (errors === undefined) console.log("  errors: not checked");
    else {
      console.log(
        `  errors: ${String(errors.length)}${errors.length >= MOST ? " or more" : ""}`,
      );
      for (const e of alike(errors))
        console.log(
          `    ${String(e.count)} × ${e.text} (${time(e.first)}${e.count > 1 ? ` to ${time(e.last)}` : ""})`,
        );
    }
  }
  if (unchecked > 0) process.exitCode = 1;
}
