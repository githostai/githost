// answers.ts on two small versions of one package: what it names, and what it leaves alone.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compared, type Compared, type Field } from "../answers.ts";

const TYPES = `
export type Older<T, Since extends keyof T> = Omit<T, Since> & Partial<Pick<T, Since>>;
export interface Answer { json<T>(): Promise<T> }
export declare const ask: () => Promise<Answer>;
`;

/** A version of a package whose types and client are these. */
function version(root: string, types: string, client: string): string {
  const src = join(root, "apps", "a", "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(
    join(root, "apps", "a", "package.json"),
    JSON.stringify({ name: "@githost/a", exports: { "./*": "./src/*" } }),
  );
  writeFileSync(join(src, "types.ts"), TYPES + types);
  writeFileSync(
    join(src, "client.ts"),
    `import { ask, type Older } from "@githost/a/types.ts";
import type * as A from "./types.ts";
${client}`,
  );
  return root;
}

function between(
  then: readonly [types: string, client: string],
  now: readonly [types: string, client: string],
): Compared {
  const dir = mkdtempSync(join(tmpdir(), "answers-test-"));
  try {
    return compared(
      version(join(dir, "then"), ...then),
      version(join(dir, "now"), ...now),
      join(import.meta.dirname, "../../.."),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const names = (fields: readonly Field[]): string[] => fields.map((f) => f.name);
const GET = `export async function get() { return (await ask()).json<A.Thing>(); }`;

void test("a new field is named once, with where it's declared and each read of it", () => {
  const found = between(
    [
      `export interface Part { id: number }
export interface Thing { parts: Part[]; by: Record<string, Part> }`,
      GET,
    ],
    [
      `export interface Part { id: number; size: number }
export interface Thing { parts: Part[]; by: Record<string, Part> }`,
      GET,
    ],
  );
  assert.deepEqual(found.added, [
    {
      name: "size",
      declared: "apps/a/src/types.ts:5",
      reads: [
        "apps/a/src/client.ts:3 get: parts[].size",
        "apps/a/src/client.ts:3 get: by[].size",
      ],
    },
  ]);
  assert.deepEqual(found.removed, []);
  assert.equal(found.compared, 1);
});

void test("a read typed by what its function returns is compared too", () => {
  const get = `export async function get(): Promise<A.Thing> { return (await ask()).json(); }
export const say = () => Response.json({ id: 1 });`;
  const found = between(
    [`export interface Thing { id: number }`, get],
    [`export interface Thing { id: number; size: number }`, get],
  );
  assert.deepEqual(names(found.added), ["size"]);
});

void test("a new field that may be left out, or is read through Older, is nothing to mend", () => {
  const then = [`export interface Thing { id: number }`, GET] as const;
  for (const field of ["size?: number", "size: number | undefined"])
    assert.deepEqual(
      between(then, [`export interface Thing { id: number; ${field} }`, GET])
        .added,
      [],
    );
  const older = between(then, [
    `export interface Thing { id: number; size: number }`,
    `export async function get(): Promise<A.Thing> {
  const said = await (await ask()).json<Older<A.Thing, "size">>();
  return { ...said, size: said.size ?? 0 };
}`,
  ]);
  assert.deepEqual(older.added, []);
  assert.deepEqual(older.mayGo, []);
});

void test("a field that could be left out and now can't is named", () => {
  const found = between(
    [`export interface Thing { size?: number }`, GET],
    [`export interface Thing { size: number }`, GET],
  );
  assert.deepEqual(names(found.added), ["size"]);
});

void test("an Older whose field the release sends may go", () => {
  const types = `export interface Thing { id: number; size: number }`;
  const client = `export async function get() { return (await ask()).json<Older<A.Thing, "size">>(); }`;
  const found = between([types, client], [types, client]);
  assert.deepEqual(names(found.mayGo), ["size"]);
  assert.deepEqual(found.added, []);
  // One the release doesn't know yet stays.
  const then = [`export interface Thing { id: number }`, GET] as const;
  assert.deepEqual(between(then, [types, client]).mayGo, []);
});

void test("an Older taken out once the release sends its field is nothing to mend", () => {
  const types = `export interface Thing { id: number; size: number }`;
  const older = `export async function get() { return (await ask()).json<Older<A.Thing, "size">>(); }`;
  assert.deepEqual(between([types, older], [types, GET]).added, []);
});

void test("so is one whose field is a key of a Record", () => {
  const types = `export interface Thing { can: Record<"edit" | "pin", boolean> }`;
  const older = `type Then = Omit<A.Thing, "can"> & { can: Older<A.Thing["can"], "pin"> };
export async function get() { return (await ask()).json<Then>(); }`;
  assert.deepEqual(between([types, older], [types, GET]).added, []);
  // One the release doesn't have is still named.
  const before = `export interface Thing { can: Record<"edit", boolean> }`;
  assert.deepEqual(names(between([before, GET], [types, GET]).added), ["pin"]);
});

void test("a field that's gone is named while the release still reads it", () => {
  const found = between(
    [`export interface Thing { id: number; size: number }`, GET],
    [`export interface Thing { id: number }`, GET],
  );
  assert.deepEqual(names(found.removed), ["size"]);
  assert.deepEqual(found.added, []);
});

void test("each kind of answer is held to its own counterpart", () => {
  const then = `export type Thing = { refused: string } | { ok: true; id: number };`;
  const wider = between(
    [then, GET],
    [
      `export type Thing = { refused: string } | { ok: true; id: number } | { later: number };`,
      GET,
    ],
  );
  assert.deepEqual([wider.added, wider.removed], [[], []]);
  const changed = between(
    [then, GET],
    [
      `export type Thing = { refused: string } | { ok: true; id: number; size: number };`,
      GET,
    ],
  );
  assert.deepEqual(names(changed.added), ["size"]);
});

void test("a union that keeps the last release's shape beside the new one takes its answer", () => {
  const then = `export interface Thing { key: string; name: string; one: string; open: boolean }`;
  const now = (more: string) =>
    `export type Thing = { key: string; name: string; many: string[]; open: boolean }${more};`;
  assert.deepEqual(
    between([then, GET], [now(` | { one: string; open: boolean }`), GET]).added,
    [],
  );
  assert.deepEqual(names(between([then, GET], [now(""), GET]).added), ["many"]);
});

void test("a read stays itself when it's given a name, or another comes before it, and a new one is listed", () => {
  const types = `export interface Thing { id: number }
export interface Other { name: string }`;
  const found = between(
    [types, GET],
    [
      types,
      `export async function get() {
  const other = await (await ask()).json<A.Other>();
  const thing = await (await ask()).json<A.Thing>();
  return { other, thing };
}`,
    ],
  );
  assert.deepEqual([found.added, found.removed], [[], []]);
  assert.deepEqual(found.reads, ["apps/a/src/client.ts:4 get"]);
});

void test("a type that holds itself is read once", () => {
  const found = between(
    [`export interface Thing { id: number; under: Thing[] }`, GET],
    [
      `export interface Thing { id: number; size: number; under: Thing[] }`,
      GET,
    ],
  );
  assert.deepEqual(names(found.added), ["size"]);
});
