// The hostnames an instance takes, checked before every deploy. With no terminal to ask in, `cf deploy` gives
// a Worker its custom domains whatever holds them: it replaces a DNS record the name has, which could be the
// operator's website, and takes the name from another Worker, which could be another githost's. So nothing but
// this check protects an address.

import { jsonOf, said, type CfResult } from "./cf.ts";

export interface DnsRecord {
  readonly name: string;
  readonly type: string;
  readonly content?: string | undefined;
}

/** The types that answer a web request, which a custom domain replaces. MX, TXT and the rest stay. */
const SERVING = new Set(["A", "AAAA", "CNAME"]);

/** What already answers at `hosts`, one line each; empty when they're free. */
export async function takenHosts(
  hosts: readonly string[],
  records: (name: string) => Promise<readonly DnsRecord[]>,
): Promise<string[]> {
  const taken: string[] = [];
  for (const host of hosts)
    for (const r of await records(host))
      if (r.name === host && SERVING.has(r.type))
        taken.push(`${r.name} ${r.type} ${r.content ?? ""}`.trim());
  return taken;
}

/** A Worker of the account's, and the hostnames it holds as custom domains (`cf workers list`). */
export interface Holder {
  readonly name: string;
  readonly hostnames: readonly string[];
}

/** The Workers that may hold an instance's hostnames. */
export interface Ours {
  /** The one at its main hostname. */
  readonly web: string;
  readonly all: readonly string[];
  /**
   * The Workers of the instance whose address this one is taking (scripts/selfhost/take-address.ts), which is
   * quiet by then. Only such a move moves an instance, or takes a hostname from another.
   */
  readonly takingFrom?: readonly string[] | undefined;
}

/**
 * Why the instance made of the Workers `ours` can't take `hosts` (its main one first), one line each; empty
 * when it can. A hostname has to be its own already, or nobody's. And an instance that's up at another address
 * stays there: a deploy with the wrong `--host` would take it off it.
 */
export async function addressProblems(
  hosts: readonly [string, ...string[]],
  ours: Ours,
  account: readonly Holder[],
  records: (name: string) => Promise<readonly DnsRecord[]>,
): Promise<string[]> {
  const problems: string[] = [];
  const free: string[] = [];
  for (const host of hosts) {
    const holder = account.find((w) => w.hostnames.includes(host));
    if (holder === undefined) free.push(host);
    else if (
      !ours.all.includes(holder.name) &&
      ours.takingFrom?.includes(holder.name) !== true
    )
      problems.push(`${host} is the Worker ${holder.name}'s`);
  }
  for (const taken of await takenHosts(free, records))
    problems.push(`${taken} is a DNS record a deploy would replace`);
  const at = account.find((w) => w.name === ours.web)?.hostnames ?? [];
  if (ours.takingFrom === undefined && at.length > 0 && !at.includes(hosts[0]))
    problems.push(
      `${ours.web} is at ${at.join(" and ")}, and a deploy would take it off there`,
    );
  return problems;
}

type Run = (args: string[]) => Promise<CfResult>;

async function ask<T>(run: Run, args: string[]): Promise<T> {
  const r = await run(args);
  if (r.code !== 0) throw new Error(`cf ${args.join(" ")} failed:\n${said(r)}`);
  return jsonOf<T>(r, `cf ${args.join(" ")}`);
}

/** Every Worker of the account's, and the hostnames it holds. */
export async function holders(run: Run): Promise<Holder[]> {
  const account: Holder[] = [];
  for (let page = 1; ; page++) {
    const batch = await ask<
      {
        name: string;
        references?: { domains?: { hostname: string }[] | null } | null;
      }[]
    >(run, [
      ...["workers", "list", "--page", String(page), "--per-page", "100"],
    ]);
    for (const w of batch)
      account.push({
        name: w.name,
        hostnames: (w.references?.domains ?? []).map((d) => d.hostname),
      });
    if (batch.length < 100) return account;
  }
}

/** addressProblems, asking the account through `cf`: every Worker's hostnames, and `zoneName`'s records. */
export async function addressProblemsNow(
  run: Run,
  zoneName: string,
  hosts: readonly [string, ...string[]],
  ours: Ours,
): Promise<string[]> {
  const account = await holders(run);
  return addressProblems(hosts, ours, account, (name) =>
    ask<DnsRecord[]>(run, [
      ...["dns", "records", "list", "--zone", zoneName],
      ...["--name-exact", name],
    ]),
  );
}
