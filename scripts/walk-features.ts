// The pictures on /features (githost#655): the part of a page each area is about, taken on a phone, because the
// column they sit in is about as wide as one. Two areas show a picture the changelog has too: Plan work, its
// Project's board (scripts/walk-changelog.ts), and Run your checks, a failed job in atlas (CUTS in scripts/ui-shots.ts).
//
//   node $CARGO_HOME/../look.ts --mine --walk scripts/walk-features.ts
//
// Put what it leaves in apps/web/src/assets/cuts/. lib/features.ts names them, with the words for each.
import { session } from "../plugins/githost/test/live.ts";
import { PHONE } from "./cuts.ts";
import type { Walk } from "./look.ts";

export default async function walk(w: Walk): Promise<void> {
  const { base, seed, check } = w;
  const cut: Walk["cut"] = (name, path, part) =>
    w.cut(name, path, { window: PHONE, ...part });

  const api = async <T>(
    method: string,
    path: string,
    body: unknown,
    token = seed.token,
  ): Promise<T> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? undefined : JSON.parse(text)) as T;
  };
  /** One picture's setting up: what fails there doesn't stop the others. */
  const part = async (what: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (e) {
      check(what, false, e instanceof Error ? e.message : String(e));
    }
  };

  /** A token for one of mara's agents, to act as it. */
  const as = async (agent: string, permissions: Record<string, string>) =>
    (
      await api<{ token: string }>(
        "POST",
        `/api/v3/users/harbor/${agent}/tokens`,
        { name: "pictures", permissions, repositories: "all" },
        seed.session,
      )
    ).token;

  await part("the team", async () => {
    // The newest agent, which has only just started, says what it's on.
    await api(
      "POST",
      "/api/v3/user/statuses",
      {
        text: "Checking that nothing on the agents page gets slower as the team grows. So far 300 agents load as fast as 30. (harbor/host#3)",
      },
      await as("suite-fresh", { issues: "write" }),
    );
    // What stopped, and the newest agent's words.
    await cut("features-team", "/agents", {
      el: ".ags-stops, .ags section:first-of-type .said-row:first-child",
    });
  });

  await part("a question, and its answer", async () => {
    const token = await as("product-head", {
      issues: "write",
      metadata: "read",
    });
    const at = `/api/v3/repos/harbor/host/issues/${String(seed.issues.spendq)}/comments`;
    // In mara's own session, as from the page: a token's name would show beside hers.
    await api(
      "POST",
      at,
      { body: "@harbor/product-head Yes, count it. I paid for it either way." },
      seed.session,
    );
    // It hears her as githost's plugin does: a session of its own on a computer, which takes the delivery in.
    const { client } = await session(base, token);
    const tool = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args }, { timeout: 70_000 }))
        .structuredContent as Record<string, unknown> | undefined;
    const begun = await tool("begin_session", {
      native_id: "features-pictures-0001",
      machine_id: "features-pictures",
      machine_name: "Pictures",
    });
    let took = 0;
    for (let i = 0; i < 5; i++) {
      const got = await tool("take_delivery", {
        wait: 10,
        ...(typeof begun?.live === "number" ? { live: begun.live } : {}),
      });
      const delivery = got?.delivery as { id: string } | null | undefined;
      if (delivery === undefined || delivery === null) break;
      await tool("ack_delivery", { id: delivery.id });
      took++;
    }
    await client.close();
    check("product-head took mara's comment in", took > 0);
    await api(
      "POST",
      at,
      { body: "Thanks. It counts now, and the requirement says so." },
      token,
    );
    await cut("features-question", "/harbor/host/issues/{issue:spendq}", {
      el: "#issue-body, .conv-list > li:nth-child(-n+3)",
      // Its repository hears that it was heard a moment after it's taken in.
      ready: async (p) => {
        for (let i = 0; i < 15; i++) {
          if ((await p.locator(".heard-yes").count()) > 0) return;
          await new Promise((done) => setTimeout(done, 2_000));
          await p.reload({ waitUntil: "load" });
        }
        check("product-head heard mara", false, 'no "heard it" after 30 s');
      },
    });
  });

  await part("what an agent is on, and its budget", () =>
    cut("features-limits", "/agents/harbor/lead", {
      el: ".ah-top, .ah-spend",
    }),
  );

  await part("who has access", () =>
    cut("features-people", "/harbor/host/people", {
      el: ".people .sheet-group:nth-child(1), .people .sheet-group:nth-child(2) h2, .people .sheet-group:nth-child(2) .item-row:nth-child(-n+3)",
      goesOn: true,
    }),
  );

  await part("the merge box", async () => {
    await api(
      "POST",
      `/api/v3/repos/harbor/host/pulls/${String(seed.pulls.listing)}/reviews`,
      { event: "APPROVE", body: "The fields are right." },
      seed.session,
    );
    // To the end of its checks: how to merge it comes after.
    await cut("features-merge", "/harbor/host/pull/{pull:listing}", {
      el: "#merge .mb-head, #merge .mb-checks",
      goesOn: true,
    });
  });

  await part("a deleted branch, to restore", async () => {
    for (const [branch, by] of [
      ["keys/saved-page", "keys-lead"],
      ["floor/schema-once", "platform-head"],
    ] as const)
      await api(
        "DELETE",
        `/api/v3/repos/harbor/host/git/refs/heads/${branch}`,
        undefined,
        await as(by, { contents: "write", metadata: "read" }),
      );
    await cut("features-branches", "/harbor/host/branches", {
      el: "section.deleted",
    });
  });

  await part("Claude Code using gh and githost", () =>
    cut("features-tools", "/agents/harbor/lead/sessions/{session:lead}", {
      el: "[data-features-pick]",
      // The newest turn where lead ran a gh command and used one of githost's tools over MCP, opened
      // with the command's answer showing.
      ready: async (p) => {
        await p.waitForSelector(".tx-steps", { timeout: 30_000 });
        // A string, as scripts/cuts.ts does: scripts are checked without the DOM's types.
        const found = await p.evaluate<boolean>(`(() => {
          const turn = [...document.querySelectorAll(".tx-steps")]
            .filter((t) => t.textContent.includes("gh pr checks") && t.textContent.includes("send"))
            .at(-1);
          if (turn === undefined) return false;
          turn.setAttribute("data-features-pick", "");
          turn.querySelector(":scope > details")?.setAttribute("open", "");
          for (const step of turn.querySelectorAll(".tx-step"))
            if (step.textContent.includes("gh pr checks")) step.querySelector("details")?.setAttribute("open", "");
          return true;
        })()`);
        check("a turn with gh and githost's tools", found);
      },
    }),
  );

  await part("a token's permissions", () =>
    cut("features-token", "/settings/tokens?new=1", {
      el: ".token-perms-set legend, .token-perms > li:nth-child(-n+4)",
      goesOn: true,
      pad: 0,
      ready: async (p) => {
        for (const [key, may] of [
          ["contents", "write"],
          ["workflows", "read"],
          ["pull_requests", "write"],
          ["issues", "write"],
        ] as const)
          await p.locator(`#perm-${key}`).selectOption(may);
      },
    }),
  );
}
