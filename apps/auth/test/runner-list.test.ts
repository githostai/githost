// The signed list of githost-runner versions a computer may take by itself (src/release/runner-list.ts): what's
// taken, and what's refused.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, it } from "node:test";
import {
  FRESH_MS,
  KEPT,
  LIST_MAX,
  NOTHING_KEPT,
  PURPOSE,
  TARGETS,
  WAIT_MS,
  isRefused,
  keptFrom,
  offered,
  readRunnerList,
  storedList,
  type KeptList,
} from "../src/release/runner-list.ts";

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  return { public: der.subarray(-32).toString("base64"), private: privateKey };
};
const ours = pair();

/** A file as whoever has `key` signs it. */
const signed = (body: string, key: KeyObject = ours.private) =>
  Uint8Array.from(
    Buffer.from(
      sign(null, Buffer.from(body), key).toString("base64") + "\n" + body,
    ),
  );

const filesFor = (version: string): Record<string, string> =>
  Object.fromEntries(
    TARGETS.map((t, i) => [
      `githost-runner-${version}-${t}`,
      String(i).repeat(64),
    ]),
  );
const entry = (version: string, more: Record<string, unknown> = {}) => ({
  version,
  commit: "c".repeat(40),
  formula: "f".repeat(64),
  files: filesFor(version),
  taken_back: false,
  ...more,
});
const bodyOf = (number: unknown, versions: unknown): string =>
  `${PURPOSE}\n${JSON.stringify({ number, versions })}\n`;

const read = (file: Uint8Array<ArrayBuffer>) =>
  readRunnerList(file, ours.public);
async function taken(number: number, ...versions: object[]) {
  const list = await read(signed(bodyOf(number, versions)));
  if (isRefused(list)) throw new Error(list.refused);
  return list;
}
async function refused(file: Uint8Array<ArrayBuffer>): Promise<string> {
  const list = await read(file);
  assert.ok(isRefused(list), "it was taken");
  return list.refused;
}

void describe("reading the list", () => {
  void it("takes one its key signed, with every version's commit and sums", async () => {
    const list = await taken(
      7,
      entry("0.9.13"),
      entry("0.9.14", { taken_back: true }),
    );
    assert.equal(list.number, 7);
    assert.match(list.digest, /^[0-9a-f]{64}$/);
    const entries = list.versions.map(({ digest, ...said }) => {
      assert.match(digest, /^[0-9a-f]{64}$/);
      return said;
    });
    assert.deepEqual(entries, [
      {
        version: "0.9.13",
        commit: "c".repeat(40),
        formula: "f".repeat(64),
        files: filesFor("0.9.13"),
        takenBack: false,
      },
      {
        version: "0.9.14",
        commit: "c".repeat(40),
        formula: "f".repeat(64),
        files: filesFor("0.9.14"),
        takenBack: true,
      },
    ]);
  });

  void it("refuses one somebody else signed, or that changed after it was signed", async () => {
    const body = bodyOf(7, [entry("0.9.13", { taken_back: true })]);
    assert.match(await refused(signed(body, pair().private)), /signature/);
    const text = Buffer.from(signed(body)).toString();
    for (const [was, is] of [
      ['"taken_back":true', '"taken_back":false'],
      ['"number":7', '"number":8'],
      ["0".repeat(64), "1".repeat(64)],
      ["}\n", "} \n"],
    ] as const) {
      const changed = text.replace(was, is);
      assert.notEqual(changed, text);
      assert.match(
        await refused(Uint8Array.from(Buffer.from(changed))),
        /signature/,
      );
    }
  });

  void it("refuses one with no signature, and any part of one", async () => {
    const body = bodyOf(7, [entry("0.9.13")]);
    for (const text of ["", "\n", "x", body, "AAAA\n" + body, "\n" + body])
      assert.match(
        await refused(Uint8Array.from(Buffer.from(text))),
        /no signature/,
      );
    const whole = signed(body);
    for (let n = 0; n < whole.length; n += 1)
      assert.ok(isRefused(await read(whole.slice(0, n))), String(n));
  });

  void it("refuses something else the same key signed", async () => {
    const json = JSON.stringify({ number: 7, versions: [entry("0.9.13")] });
    for (const body of [
      json,
      "\n" + json,
      `${PURPOSE}0\n${json}`,
      `${PURPOSE} ${json}`,
      `\u{feff}${PURPOSE}\n${json}`,
    ])
      assert.match(await refused(signed(body)), /isn't a list/);
  });

  void it("refuses the whole of one with any fault in it", async () => {
    const good = entry("0.9.13");
    const { taken_back: _, ...unsaid } = entry("0.9.14");
    const five = filesFor("0.9.14");
    delete five[`githost-runner-0.9.14-${TARGETS[0]}`];
    for (const bad of [
      unsaid,
      entry("0.9.14", { taken_back: "false" }),
      entry("0.9.14", { files: five }),
      entry("0.9.14", {
        files: { ...filesFor("0.9.14"), another: "0".repeat(64) },
      }),
      // Another version's archives, which a computer would then take for this one's.
      entry("0.9.14", { files: filesFor("0.9.12") }),
      entry("0.9.14", { commit: "main" }),
      entry("0.9.14", { formula: "F".repeat(64) }),
      ...["0.9", "0.9.14-dev", "00.9.14", "v0.9.14", "0.9.14\n"].map((v) =>
        entry(v),
      ),
      null,
      "0.9.14",
    ])
      assert.match(
        await refused(signed(bodyOf(7, [good, bad]))),
        /entry 2 can't be read/,
      );
    assert.match(
      await refused(
        signed(bodyOf(7, [good, entry("0.9.13", { taken_back: true })])),
      ),
      /0\.9\.13 twice/,
    );
    for (const number of [0, -1, 1.5, "7", null, 2 ** 53])
      assert.match(await refused(signed(bodyOf(number, [good]))), /number/);
    assert.match(await refused(signed(bodyOf(7, {}))), /no versions/);
    assert.match(await refused(signed(`${PURPOSE}\n{`)), /JSON/);
    assert.match(
      await refused(signed(bodyOf(7, []) + " ".repeat(LIST_MAX))),
      /too large/,
    );
  });
});

const AT = 1_800_000_000_000;
const HOUR = 3_600_000;
const none: readonly string[] = [];
/** A list read at `at`, over what was kept before. */
const after = async (
  before: KeptList,
  at: number,
  number: number,
  ...versions: object[]
) => keptFrom(await taken(number, ...versions), before, at, 1);
/** The same list read again at `at`, as it is every hour. */
const again = (kept: KeptList, at: number): KeptList => ({
  ...kept,
  readAt: at,
});
const offer = (
  running: string,
  kept: KeptList,
  now: number,
  withdrawn: readonly string[] = none,
) => offered(running, kept, now, withdrawn)?.version;

void describe("which list stands", () => {
  void it("only ever goes up, and one number is one list", async () => {
    const seven = await after(NOTHING_KEPT, AT, 7, entry("0.9.13"));
    assert.equal(seven.held?.number, 7);
    assert.equal(seven.fault, undefined);
    const same = await after(seven, AT + 1, 7, entry("0.9.13"));
    assert.deepEqual([same.fault, same.readAt], [undefined, AT + 1]);
    assert.equal((await after(seven, AT, 8)).held?.number, 8);
    for (const [number, why] of [
      [6, /lower than 7/],
      [7, /isn't the list numbered 7/],
    ] as const) {
      const old = await after(seven, AT + 1, number, entry("0.9.14"));
      assert.match(old.fault?.refused ?? "", why);
      assert.equal(old.fault?.atOnce, true);
      assert.deepEqual(old.held, seven.held);
      assert.deepEqual(old.versions, []);
      assert.equal(old.readAt, AT);
    }
  });

  void it("is never below the lowest this githost takes, though it has read none before", async () => {
    const low = keptFrom(await taken(7), NOTHING_KEPT, AT, 8);
    assert.match(low.fault?.refused ?? "", /below 8/);
    assert.equal(low.held, undefined);
    assert.equal(
      keptFrom(await taken(8), NOTHING_KEPT, AT, 8).fault,
      undefined,
    );
  });

  void it("is missed only once there has been one", async () => {
    assert.deepEqual(keptFrom("missing", NOTHING_KEPT, AT, 1), NOTHING_KEPT);
    const kept = await after(NOTHING_KEPT, AT, 7, entry("0.9.13"));
    assert.match(
      keptFrom("missing", kept, AT, 1).fault?.refused ?? "",
      /isn't there/,
    );
  });

  void it("is kept as it was read", async () => {
    const kept = await after(
      NOTHING_KEPT,
      AT,
      7,
      entry("0.9.13"),
      entry("0.9.14", { taken_back: true }),
    );
    const { held, ...rest } = kept;
    const row = { number: held?.number ?? 0, digest: held?.digest ?? "" };
    assert.deepEqual(
      await storedList({ ...row, kept: JSON.stringify(rest) }),
      kept,
    );
    for (const broken of ["{", "null", "[]", '{"versions":[{}],"seen":[1]}'])
      assert.deepEqual(
        (await storedList({ ...row, kept: broken })).versions,
        [],
      );
  });

  void it("is kept for its newest versions alone, so what's kept stays small", async () => {
    const kept = await after(
      NOTHING_KEPT,
      AT,
      7,
      ...Array.from({ length: KEPT + 5 }, (_, i) => entry(`0.9.${String(i)}`)),
    );
    assert.equal(kept.versions.length, KEPT);
    assert.equal(kept.versions[0]?.version, `0.9.${String(KEPT + 4)}`);
    assert.equal(kept.versions.at(-1)?.version, "0.9.5");
    assert.equal(kept.seen.length, KEPT);
  });
});

void describe("what a computer is offered", () => {
  const day = AT + WAIT_MS;

  void it("is a newer version, with its sums, a day after it was first seen", async () => {
    const kept = again(await after(NOTHING_KEPT, AT, 7, entry("0.9.13")), day);
    assert.deepEqual(
      offered("0.9.12", kept, day, none)?.files,
      filesFor("0.9.13"),
    );
    assert.equal(offer("0.9.12", kept, day - 1), undefined);
  });

  void it("is the newest that has waited, though newer ones come every few hours", async () => {
    const three = [entry("0.9.13"), entry("0.9.14"), entry("0.9.15")];
    let kept = await after(NOTHING_KEPT, AT, 1, three[0] ?? {});
    kept = await after(kept, AT + 10 * HOUR, 2, ...three.slice(0, 2));
    kept = await after(kept, AT + 28 * HOUR, 3, ...three);
    assert.equal(offer("0.9.12", kept, AT + 30 * HOUR), "0.9.13");
    kept = again(kept, AT + 34 * HOUR);
    assert.equal(offer("0.9.12", kept, AT + 34 * HOUR), "0.9.14");
  });

  void it("is never an older version, the same, or anything for a build between two releases", async () => {
    const kept = again(await after(NOTHING_KEPT, AT, 7, entry("0.9.13")), day);
    for (const running of [
      "0.9.13",
      "0.9.14",
      "0.10.0",
      "1.0.0",
      "0.9.12-dev",
      "0.9",
      "",
    ])
      assert.equal(offer(running, kept, day), undefined, running);
    // By their numbers, not their letters.
    const ten = await after(NOTHING_KEPT, AT, 7, entry("0.10.0"));
    assert.equal(offer("0.9.13", again(ten, day), day), "0.10.0");
  });

  void it("leaves out what's taken back or withdrawn by this githost, for the one before", async () => {
    const kept = again(
      await after(
        NOTHING_KEPT,
        AT,
        7,
        entry("0.9.13"),
        entry("0.9.14"),
        entry("0.9.15", { taken_back: true }),
      ),
      day,
    );
    assert.equal(offer("0.9.12", kept, day), "0.9.14");
    assert.equal(offer("0.9.12", kept, day, ["0.9.14"]), "0.9.13");
    assert.equal(offer("0.9.12", kept, day, ["0.9.13", "0.9.14"]), undefined);
  });

  void it("is nothing once the list can't be read or is refused, and goes on without a new wait when it can", async () => {
    const good = await after(NOTHING_KEPT, AT, 7, entry("0.9.13"));
    for (const bad of [
      "missing",
      { refused: "its signature is wrong", atOnce: true },
    ] as const) {
      const kept = keptFrom(bad, good, day, 1);
      assert.equal(offer("0.9.12", kept, day), undefined);
      const back = await after(kept, day + HOUR, 7, entry("0.9.13"));
      assert.equal(offer("0.9.12", back, day + HOUR), "0.9.13");
    }
  });

  void it("is nothing once the list hasn't been read for three hours", async () => {
    const kept = again(await after(NOTHING_KEPT, AT, 7, entry("0.9.13")), day);
    assert.equal(offer("0.9.12", kept, day + FRESH_MS), "0.9.13");
    assert.equal(offer("0.9.12", kept, day + FRESH_MS + 1), undefined);
  });

  void it("waits its day again when anything of it changed, though its version is an old one", async () => {
    const first = await after(NOTHING_KEPT, AT, 7, entry("0.9.13"));
    const sums = filesFor("0.9.13");
    sums[`githost-runner-0.9.13-${TARGETS[5]}`] = "9".repeat(64);
    for (const change of [
      { files: sums },
      { commit: "d".repeat(40) },
      { formula: "e".repeat(64) },
    ]) {
      const next = await after(first, day, 8, entry("0.9.13", change));
      assert.equal(offer("0.9.12", next, day), undefined);
      // Even where nobody looked again at what was seen.
      const careless = { ...next, seen: first.seen };
      assert.equal(offer("0.9.12", careless, day + WAIT_MS), undefined);
      const waited = again(next, day + WAIT_MS);
      assert.equal(offer("0.9.12", waited, day + WAIT_MS - 1), undefined);
      assert.equal(offer("0.9.12", waited, day + WAIT_MS), "0.9.13");
    }
  });

  void it("waits its day again when it was taken back or left out, and is back as it was", async () => {
    const first = await after(NOTHING_KEPT, AT, 7, entry("0.9.13"));
    for (const between of [[entry("0.9.13", { taken_back: true })], []]) {
      const gone = await after(first, AT + HOUR, 8, ...between);
      const back = await after(gone, day, 9, entry("0.9.13"));
      assert.equal(offer("0.9.12", back, day), undefined);
      const later = day + WAIT_MS;
      assert.equal(offer("0.9.12", again(back, later), later), "0.9.13");
    }
  });

  void it("doesn't wait again for its archives named in another order", async () => {
    const turned = Object.fromEntries(
      Object.entries(filesFor("0.9.13")).reverse(),
    );
    const first = await after(NOTHING_KEPT, AT, 7, entry("0.9.13"));
    const next = await after(first, day, 8, entry("0.9.13", { files: turned }));
    assert.equal(offer("0.9.12", next, day), "0.9.13");
  });
});
