// The pictures on /features (githost#655): the part of a page each area is about, taken on a phone, because the
// column they sit in is about as wide as one. Two areas show a picture the changelog has too: Plan work, its
// Project's board (scripts/walk-changelog.ts), and Run your checks, a failed job in atlas (CUTS in scripts/ui-shots.ts).
//
//   node $CARGO_HOME/../look.ts --mine --walk scripts/walk-features.ts
//
// Put what it leaves in apps/web/src/assets/cuts/. lib/features.ts names them, with the words for each.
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
      body: JSON.stringify(body),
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

  await part("the team", () =>
    cut("features-team", "/agents", {
      el: ".ags-stops, .ags section:first-of-type .said-row:nth-child(-n+2)",
      goesOn: true,
    }),
  );

  await part("a question, and its answer", async () => {
    const asker = "harbor/product-head";
    const { token } = await api<{ token: string }>(
      "POST",
      `/api/v3/users/${asker}/tokens`,
      {
        name: "pictures",
        permissions: { issues: "write" },
        repositories: "all",
      },
      seed.session,
    );
    const at = `/api/v3/repos/harbor/host/issues/${String(seed.issues.spendq)}/comments`;
    await api("POST", at, {
      body: `@${asker} Yes, count it. I paid for it either way.`,
    });
    await api(
      "POST",
      at,
      {
        body: "Thanks. It counts now, and the requirement says so.",
      },
      token,
    );
    await cut("features-question", "/harbor/host/issues/{issue:spendq}", {
      el: "#issue-body, .conv-list > li:nth-child(-n+2)",
    });
  });

  await part("what an agent may do", () =>
    cut("features-limits", "/agents/harbor/lead", {
      el: "section[aria-labelledby=may-h] h2, section[aria-labelledby=may-h] .set-sheet",
    }),
  );

  await part("who has access", () =>
    cut("features-people", "/harbor/host/people", {
      el: ".people .sheet-group:first-of-type h2, .people .sheet-group:first-of-type .item-row:nth-child(-n+4)",
      goesOn: true,
    }),
  );

  await part("the merge box", async () => {
    await api(
      "POST",
      `/api/v3/repos/harbor/host/pulls/${String(seed.pulls.listing)}/reviews`,
      { event: "APPROVE", body: "The fields are right." },
    );
    await cut("features-merge", "/harbor/host/pull/{pull:listing}", {
      el: "#merge",
    });
  });

  await part("the files", () =>
    cut("features-files", "/harbor/host", { el: ".filelist" }),
  );

  await part("a token's permissions", () =>
    cut("features-token", "/settings/tokens?new=1", {
      el: ".token-perms-set legend, .token-perms > li:nth-child(-n+4)",
      goesOn: true,
    }),
  );
}
