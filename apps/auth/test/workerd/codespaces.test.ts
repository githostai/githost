// Who may read or change an account's Codespaces secrets (codespaces-ops.ts): the person itself or an
// organization's owner, on a full credential, never an agent; the subscription names only from a site
// administrator, and the login only at a person's account. The claim auth signs is for that account alone.
import { importIssuerKeys, getAuthClaims } from "@githost/lib/claims";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SESSION_FIXTURES } from "../fixtures/session.ts";
import { ACCOUNTS, type Account as Named } from "../fixtures/fixture.ts";
import { construct, makeWorld, principalSeal, stubOf } from "./replay.ts";

async function world(): Promise<void> {
  await makeWorld(SESSION_FIXTURES.start);
  for (const other of ["org", "stranger"] as const) {
    const made = await construct(other);
    if (made.status !== 201) throw new Error(await made.text());
  }
}

async function claim(
  account: Named,
  bearer: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(account).fetch(
    "https://auth/codespaces/claim",
    {
      method: "POST",
      headers: { Authorization: "Bearer " + bearer },
      body: JSON.stringify(body),
    },
  );
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

const seal = (as: Named): Promise<string> => principalSeal(as, "session");
const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

describe("an account's codespace secrets", () => {
  it("are the person's own and an organization's owners', on a full credential, never an agent's", async () => {
    await world();
    for (const write of [false, true]) {
      expect(
        (
          await claim("person", await seal("person"), {
            for: "codespaces",
            write,
          })
        ).status,
      ).toBe(200);
      expect(
        (await claim("org", await seal("person"), { for: "codespaces", write }))
          .status,
      ).toBe(200);
      expect(
        (
          await claim("person", await seal("stranger"), {
            for: "codespaces",
            write,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await claim("org", await seal("stranger"), {
            for: "codespaces",
            write,
          })
        ).status,
      ).toBe(403);
      const byAgent = await claim("person", await seal("agent"), {
        for: "codespaces",
        write,
      });
      expect(byAgent.status).toBe(403);
      // In codespaces' words, not the runners guard's.
      expect(String(field(byAgent.body, "message"))).toContain(
        "Codespaces secrets",
      );
      // An organization's variables, refused in theirs.
      const variables = await claim("org", await seal("agent"), {
        for: "variables",
        write,
      });
      expect(variables.status).toBe(403);
      expect(String(field(variables.body, "message"))).toContain(
        "Organization variables are managed by a person",
      );
      // Its Actions secrets too (githost#638), and each says who can change them, an agent and a person alike.
      const actions = await claim("org", await seal("agent"), {
        for: "actions",
        write,
      });
      expect(actions.status).toBe(403);
      expect(String(field(actions.body, "message"))).toMatch(
        /^Organization Actions secrets are managed by a person, not an agent: .*\. An owner of \S+ can change them$/,
      );
      const member = await claim("org", await seal("stranger"), {
        for: "actions",
        write,
      });
      expect(member.status).toBe(403);
      expect(String(field(member.body, "message"))).toMatch(
        /^Organization Actions secrets .*An owner of \S+ can change them$/,
      );
      expect(
        (
          await claim("person", await principalSeal("person", "fine-grained"), {
            for: "codespaces",
            write,
          })
        ).status,
      ).toBe(403);
    }
    // An app they connected is them (githost#583).
    expect(
      (
        await claim("person", await principalSeal("person", "session", true), {
          for: "codespaces",
          write: true,
          name: "deploy_token",
        })
      ).status,
    ).toBe(200);
  });

  it("signs a claim for that account alone, which records who decided", async () => {
    await world();
    const answer = await claim("org", await seal("person"), {
      for: "codespaces",
      write: true,
      name: "deploy_token",
    });
    expect(answer.status).toBe(200);
    // Who decided, as the audit entry written with each change says it: the person, signed in.
    expect(field(answer.body, "actor")).toEqual({
      by: { kind: "user", id: ACCOUNTS.person, owner: null, chain: [] },
      through: { kind: "signed-in", id: null, session: null },
      login: "mona",
    });
    const opened = await getAuthClaims(
      new Request("https://repo", {
        headers: {
          Authorization: "Bearer " + String(field(answer.body, "token")),
        },
      }),
      {
        keys: await importIssuerKeys(
          env.PRINCIPAL_PUBLIC_KEYS,
          env.SERVICE_PUBLIC_KEYS,
        ),
        self: "repo",
      },
    );
    expect(opened?.iss).toBe("auth");
    expect(opened?.claims).toMatchObject({
      kind: "service",
      purpose: "codespaces",
      acting: { kind: "for", id: ACCOUNTS.org },
    });
    // A person's own account says so, and the keys object holds every secret there "selected".
    const own = await claim("person", await seal("person"), {
      for: "codespaces",
      write: true,
      name: "deploy_token",
    });
    expect(own.status).toBe(200);
    const ownOpened = await getAuthClaims(
      new Request("https://repo", {
        headers: {
          Authorization: "Bearer " + String(field(own.body, "token")),
        },
      }),
      {
        keys: await importIssuerKeys(
          env.PRINCIPAL_PUBLIC_KEYS,
          env.SERVICE_PUBLIC_KEYS,
        ),
        self: "repo",
      },
    );
    expect(ownOpened?.claims).toMatchObject({
      kind: "service",
      purpose: "codespaces-user",
      acting: { kind: "for", id: ACCOUNTS.person },
    });
  });

  it("keeps a subscription's credentials to a site administrator, and the login to a person's own account", async () => {
    await world();
    for (const name of [
      "CLAUDE_CODE_OAUTH_TOKEN",
      "remote_control_credentials_json",
    ]) {
      const refused = await claim("person", await seal("person"), {
        for: "codespaces",
        write: true,
        name,
      });
      expect(refused.status).toBe(403);
      expect(field(refused.body, "type")).toBe("subscription-token");
      expect(
        (
          await claim("admin", await seal("admin"), {
            for: "codespaces",
            write: true,
            name,
          })
        ).status,
      ).toBe(200);
    }
    // Reading them, or setting any other name, isn't held to it.
    expect(
      (
        await claim("person", await seal("person"), {
          for: "codespaces",
          write: false,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await claim("person", await seal("person"), {
          for: "codespaces",
          write: true,
          name: "ANTHROPIC_API_KEY",
        })
      ).status,
    ).toBe(200);
    // The login is one person's: never an organization's, an administrator owner's either.
    const atOrg = await claim("org", await seal("person"), {
      for: "codespaces",
      write: true,
      name: "REMOTE_CONTROL_CREDENTIALS_JSON",
    });
    expect(atOrg.status).toBe(422);
  });
});
