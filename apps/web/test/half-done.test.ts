// A page whose first step was saved and whose second failed says what was saved, however the second failed
// (githost/githost#858): an error page would say none of it happened.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Services } from "../src/lib/services/request.ts";
import "./as-built.ts";

const { createOrganization } = await import("../src/lib/account/org-new.ts");
const { onGithostNow } = await import("../src/lib/account/start-again.ts");

type Answer = () => Promise<Response>;

const lost: Answer = () => Promise.reject(new Error("Network connection lost"));
const refused: Answer = () =>
  Promise.resolve(
    Response.json({ type: "busy", message: "No room" }, { status: 409 }),
  );

/** One Worker or object whose routes are answered by `answers`, by method and path. */
const binding = (answers: Readonly<Record<string, Answer>>) => ({
  fetch: (url: string, init: { method?: string }) => {
    const asked = `${init.method ?? "GET"} ${new URL(url).pathname}`;
    const answer = answers[asked];
    if (answer === undefined) throw new Error("not expected: " + asked);
    return answer();
  },
});

function services(env: unknown, rows: readonly unknown[] = []): Services {
  const statement = {
    bind: () => statement,
    all: () => Promise.resolve({ results: rows }),
  };
  const s: Partial<Record<keyof Services, unknown>> = {
    viewerId: 1,
    seal: "seal",
    rid: "test",
    env: () => Promise.resolve(env),
    claim: () => Promise.resolve("claim"),
    withSeal: (call: (on: string) => Promise<unknown>) => call("seal"),
    directory: () =>
      Promise.resolve({
        db: {
          withSession: () => ({
            prepare: () => statement,
            getBookmark: () => null,
          }),
        },
      }),
    budget: { spend: () => undefined },
  };
  return s as Services;
}

void describe("an organization made whose base role isn't set", () => {
  for (const [how, answer] of [
    ["refused", refused],
    ["lost", lost],
  ] as const)
    void it(`is made, and its page says what's left to do: ${how}`, async () => {
      const s = services({
        AuthService: binding({
          "POST /service/accounts": () =>
            Promise.resolve(
              Response.json({ accountId: 7, login: "harbor" }, { status: 201 }),
            ),
        }),
        TenantDomain: {
          getByName: () => binding({ "PUT /reach/base": answer }),
        },
      });
      assert.deepEqual(
        await createOrganization(s, {
          login: "harbor",
          fullName: "",
          base: "write",
        }),
        { login: "harbor", baseLeftRead: true },
      );
    });
});

void describe("an agent's wait taken back, and githost not starting it", () => {
  const press = async (start: Answer) =>
    await onGithostNow(
      services(
        {
          AccountDomain: {
            getByName: () =>
              binding({
                "GET /claude": () =>
                  Promise.resolve(
                    Response.json({
                      containers: true,
                      credential: { state: "set" },
                    }),
                  ),
                "DELETE /session": () =>
                  Promise.resolve(new Response(null, { status: 204 })),
                "POST /session": start,
              }),
          },
        },
        [
          {
            asked: "harbor/pilot",
            id: 9,
            owner_id: 7,
            owner: "harbor",
            name: "pilot",
            created_at: 1,
          },
        ],
      ),
      "harbor/pilot",
    );

  void it("says its wait is over, and why it didn't start", async () => {
    assert.deepEqual(await press(refused), {
      started: false,
      why: "pilot isn't waiting for its computer anymore, but it didn't start on githost: No room. Start it again from here",
    });
  });

  void it("says githost didn't say, where its answer was lost", async () => {
    assert.deepEqual(await press(lost), {
      started: false,
      why: "pilot isn't waiting for its computer anymore, and githost didn't say whether it started here. If it isn't running in a minute, start it again from here",
    });
  });
});
