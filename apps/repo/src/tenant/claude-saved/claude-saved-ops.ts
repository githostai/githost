// Which audit copies say a person saved, or gave an agent, a secret that agents sign in to Claude with
// (githost#744). The account's keys object writes an entry with each such change and sends it here until it's
// taken (keys-audit.ts), so nothing else has to tell this Tenant. It writes none when a refreshed sign-in is
// put back, so a refresh wakes nobody.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import { countItems } from "@githost/lib/row-meter-part";
import { LOGIN_NAME, MODEL_LOGIN_NAMES } from "@githost/lib/secret-names";
import type * as Tenant from "../tenant.ts";
import * as ClaudeSavedActor from "./claude-saved-actor.ts";

type Copy = Audit.CopiesBody["copies"][number];

/** A Claude secret's state in an entry: what agents sign in with, never a job's (`for` actions). */
const isClaudes = (state: Audit.Entry["after"]): boolean => {
  const name = state?.["name"];
  return (
    state?.["for"] === "codespaces" &&
    typeof name === "string" &&
    (name === LOGIN_NAME || MODEL_LOGIN_NAMES.has(name))
  );
};

/**
 * Who saved a Claude secret, gave an agent one, or had an organization's reach more repositories, by this entry: which
 * agent (null: any of the account's), and who did it. Undefined for anything else: one narrowed or deleted, one brought back from a backup, or a change
 * no person made.
 */
function savedBy(
  { entry: text, names }: Copy,
  { tenantId: accountId, kind }: Pick<Tenant.Val, "tenantId" | "kind">,
): Omit<ClaudeSavedActor.Message, "type" | "after"> | undefined {
  // Written by the audit_entry trigger in the keys object, and kept as sent.
  const entry = JSON.parse(text) as Audit.Entry;
  const { by, on, who, what, before, after, at } = entry;
  if (
    by?.kind !== "user" ||
    on.kind !== "account" ||
    Number(on.id) !== accountId ||
    after === null ||
    !isClaudes(after)
  )
    return undefined;
  const login = names.find((n) => n.id === by.id)?.name;
  if (login === undefined) return undefined;
  const person = { id: by.id, login };
  if (what === "secret") {
    const fresh = before?.["version"] !== after["version"];
    const wider =
      (before?.["agents"] !== "all" && after["agents"] === "all") ||
      // An organization's is for the repositories chosen; a person's goes wherever their agents work.
      (kind === "Organization" &&
        before?.["visibility"] !== after["visibility"] &&
        after["visibility"] !== "selected");
    return after["restoredFrom"] === undefined && (fresh || wider)
      ? { by: person, agent: null, at }
      : undefined;
  }
  if (what !== "secret-use" || before !== null) return undefined;
  if (who?.kind === "account") return { by: person, agent: Number(who.id), at };
  return who?.kind === "repository" && kind === "Organization"
    ? { by: person, agent: null, at }
    : undefined;
}

const isHere = (sql: SqlStorage, origin: string, seq: number): boolean =>
  sql
    .exec(
      "SELECT 1 FROM audit_log WHERE origin = ? AND origin_seq = ?",
      origin,
      seq,
    )
    .toArray().length > 0;

/**
 * Queue a word to the agents asleep for want of what `copies` say was saved. Call it in the transaction that keeps
 * the copies, before it does: one that's here already was heard, however often it's sent. Several saves in one
 * page are one walk, by the newest: each agent finds what's kept now for itself.
 */
function hear(
  context: Tenant.Context,
  origin: string,
  copies: readonly Copy[],
): void {
  const { sql, entity } = context;
  if (origin !== "s" + String(entity.tenantId)) return;
  const heard = copies.flatMap((copy) => {
    const saved = savedBy(copy, entity);
    return saved === undefined || isHere(sql, origin, copy.seq) ? [] : [saved];
  });
  const all = heard.findLast((h) => h.agent === null);
  const saves =
    all === undefined
      ? [...new Map(heard.map((h) => [h.agent, h])).values()]
      : [all];
  // The route's own rows are for one word; a page can give a secret to many agents, a word each.
  countItems(Math.max(0, saves.length - 1));
  for (const saved of saves) ClaudeSavedActor.queue(sql, saved);
}

export { hear };
