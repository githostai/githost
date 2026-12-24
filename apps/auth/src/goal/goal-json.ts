// The goal aspect's JSON columns, read back without casts: each reader builds its value from what it
// checked, and throws on one this aspect didn't write.
import * as Session from "../session/session.ts";
import * as Goal from "./goal.ts";

const { isRecord } = Session;
const malformed = (what: string): Error =>
  new Error("goal row: malformed " + what);

function parse(text: string, what: string): Readonly<Record<string, unknown>> {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw malformed(what);
  return value;
}

const int = (value: unknown, what: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw malformed(what);
  return value;
};
const str = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw malformed(what);
  return value;
};

function issueOf(value: unknown): Goal.Issue | null {
  if (value === null) return null;
  if (!isRecord(value)) throw malformed("issue");
  return {
    repository: str(value.repository, "issue"),
    number: int(value.number, "issue"),
  };
}

function evidenceOf(value: unknown): Goal.Evidence[] {
  if (!Array.isArray(value)) throw malformed("evidence");
  return value.map((e: unknown) => {
    const kind = Goal.EVIDENCE_KINDS.find((k) => isRecord(e) && e.kind === k);
    if (!isRecord(e) || kind === undefined) throw malformed("evidence");
    return { kind, ref: str(e.ref, "evidence") };
  });
}

function calledOf(v: Readonly<Record<string, unknown>>): Goal.Called {
  if (v.verdict !== "done" && v.verdict !== "not_yet") throw malformed("call");
  return {
    verdict: v.verdict,
    reason: str(v.reason, "call"),
    evidence: evidenceOf(v.evidence),
    overrules: v.overrules === null ? null : int(v.overrules, "call"),
    ...(isRecord(v.merged)
      ? {
          merged: {
            repo: str(v.merged.repo, "call"),
            number: int(v.merged.number, "call"),
          },
        }
      : {}),
  };
}

const issue = (text: string | null): Goal.Issue | null =>
  text === null ? null : issueOf(parse(text, "issue"));

function claim(text: string | null): Goal.Claim | null {
  if (text === null) return null;
  const v = parse(text, "claim");
  return { at: int(v.at, "claim"), evidence: evidenceOf(v.evidence) };
}

function merged(text: string | null): Goal.Merged[] {
  const all: unknown = text === null ? [] : JSON.parse(text);
  if (!Array.isArray(all)) throw malformed("merged");
  return all.map((m: unknown) => {
    if (!isRecord(m)) throw malformed("merged");
    return {
      by: int(m.by, "merged"),
      repoId: int(m.repoId, "merged"),
      repo: str(m.repo, "merged"),
      number: int(m.number, "merged"),
      at: int(m.at, "merged"),
    };
  });
}

function lastCall(text: string | null): Goal.LastCall | null {
  if (text === null) return null;
  const v = parse(text, "call");
  return {
    ...calledOf(v),
    seq: int(v.seq, "call"),
    by: int(v.by, "call"),
    at: int(v.at, "call"),
    version: int(v.version, "call"),
  };
}

/** What an act says, by its row's kind. */
function said(kind: Goal.Act["kind"], text: string): Goal.ActSaid {
  const v = parse(text, "act");
  if (kind === "call") return { kind, ...calledOf(v) };
  if (kind === "claim") return { kind, evidence: evidenceOf(v.evidence) };
  if (v.goal === null) return { kind, goal: null };
  if (!isRecord(v.goal)) throw malformed("act");
  return {
    kind,
    goal: {
      sentence: str(v.goal.sentence, "act"),
      body: str(v.goal.body, "act"),
      issue: issueOf(v.goal.issue),
    },
  };
}

function restOn(w: unknown): Session.RestOn {
  if (!isRecord(w)) throw malformed("rest");
  return {
    on: str(w.on, "rest"),
    account: w.account === null ? null : int(w.account, "rest"),
    repoId: w.repoId === null ? null : int(w.repoId, "rest"),
    thing: w.thing === null ? null : str(w.thing, "rest"),
    ...(w.asks === true ? { asks: true } : {}),
    ...(w.at === undefined ? {} : { at: int(w.at, "rest") }),
    ...(w.answeredAt === undefined
      ? {}
      : { answeredAt: int(w.answeredAt, "rest") }),
  };
}

function rest(text: string): Session.Rest {
  const v = parse(text, "rest");
  const { as, on, what, personOnly } = v;
  if (
    (as !== "waiting" && as !== "idle" && as !== "stalled") ||
    !Array.isArray(on) ||
    !Array.isArray(what) ||
    typeof personOnly !== "boolean"
  )
    throw malformed("rest");
  return {
    as,
    on: on.map((k: unknown) => str(k, "rest")),
    what: what.map(restOn),
    personOnly,
    at: int(v.at, "rest"),
    wakeAt: v.wakeAt === null ? null : int(v.wakeAt, "rest"),
    lookAt: v.lookAt === null ? null : int(v.lookAt, "rest"),
  };
}

export { claim, issue, lastCall, merged, rest, said };
