// What the templates aspect reads from a body, for its route and for construction. Pure.
import * as Acts from "../acts/acts.ts";
import { isRefName } from "../refs/refs.ts";
import type * as Templates from "./templates.ts";
import { MAX_BRANCHES } from "./templates.ts";

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const isId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** 1 to MAX_BRANCHES {name, oid}, or undefined. */
function parseHeads(v: unknown): Templates.Head[] | undefined {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_BRANCHES)
    return undefined;
  const heads: Templates.Head[] = [];
  for (const h of v) {
    const name: unknown = Reflect.get(Object(h), "name");
    const oid: unknown = Reflect.get(Object(h), "oid");
    if (
      typeof name !== "string" ||
      !isRefName("refs/heads/" + name) ||
      typeof oid !== "string" ||
      !OID.test(oid)
    )
      return undefined;
    heads.push({ name, oid });
  }
  return heads;
}

/** Construction's `template`, or undefined. */
function parseInit(v: unknown): Templates.Init | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const source: unknown = Reflect.get(v, "source");
  const name: unknown = Reflect.get(v, "name");
  const everyBranch: unknown = Reflect.get(v, "everyBranch");
  const heads = parseHeads(Reflect.get(v, "heads"));
  const reader = Acts.parse(Reflect.get(v, "reader"));
  return isId(source) &&
    typeof name === "string" &&
    typeof everyBranch === "boolean" &&
    heads !== undefined &&
    reader !== undefined
    ? { source, name, everyBranch, heads, reader }
    : undefined;
}

/** A create's `template`: absent, or {id, name, everyBranch?}; "bad" for anything else. */
function parseAsk(v: unknown): Templates.Ask | undefined | "bad" {
  if (v === undefined) return undefined;
  const id: unknown = Reflect.get(Object(v), "id");
  const everyBranch: unknown = Reflect.get(Object(v), "everyBranch") ?? false;
  const name: unknown = Reflect.get(Object(v), "name");
  return isId(id) &&
    typeof name === "string" &&
    typeof everyBranch === "boolean"
    ? { id, name, everyBranch }
    : "bad";
}

export { parseAsk, parseHeads, parseInit };
