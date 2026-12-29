// Two agents ask their person on one issue (githost#1162), on a deployed githost, as a test account: neither has a
// session, and Home keeps both questions, also once the issue has been opened; one taking its own back leaves the other's;
// and the person's answer ends it. No model runs: the agents' calls are made here.
//
//   LIVE_NAME=phone GITHOST_WALK_TOKEN="$(cat <file>)" node scripts/live.ts --stand-in <login> scripts/walk-asked-together-live.ts
//
// It makes a private repository and two agents, all named asked-…, and takes them away.
import { liveCalls } from "./live-calls.ts";
import type { LiveWalk } from "./live.ts";

const TITLE = "Show how deep each mooring is";

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, step, check, shot } = w;
  const api = liveCalls(w);
  const tag = `asked-${Date.now().toString(36).slice(-5)}`;
  const { login } = (await api("GET", "/api/v3/user")) as { login: string };
  const repo = `${login}/${tag}`;
  const made: string[] = [];
  const row = page.locator(".wt-row").filter({ hasText: TITLE });
  const says = async (
    what: string,
    has: readonly string[],
    not: readonly string[],
  ): Promise<void> => {
    let texts: string[] = [];
    const right = (): boolean =>
      texts.length === 1 &&
      has.every((h) => texts[0]?.includes(h) === true) &&
      !not.some((n) => texts[0]?.includes(n) === true);
    for (let i = 0; i < 30 && !right(); i++) {
      if (i > 0) await page.waitForTimeout(1_000);
      await page.goto(base + "/", { waitUntil: "domcontentloaded" });
      texts = (await row.allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
    }
    check(what, right(), texts);
  };
  try {
    step("makes a repository, an issue and two agents");
    await api("POST", "/api/v3/user/repos", {
      name: tag,
      auto_init: true,
      private: true,
    });
    const { number } = (await api("POST", `/api/v3/repos/${repo}/issues`, {
      title: TITLE,
    })) as { number: number };
    const tokens: string[] = [];
    for (const name of [`${tag}-chart`, `${tag}-notes`]) {
      const agent = (await api("POST", "/api/v3/user/agents", { name })) as {
        token: string;
      };
      made.push(name);
      tokens.push(agent.token);
      await api(
        "PUT",
        `/api/v3/repos/${repo}/collaborators/${login}%2F${name}`,
        { permission: "push" },
      );
    }
    const asks = async (
      who: number,
      words: string,
      waits: boolean,
    ): Promise<void> => {
      const answer = await api(
        "POST",
        "/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "comment",
            arguments: {
              repo,
              number,
              markdown: `@${login} ${words}`,
              asks: waits,
            },
          },
        },
        tokens[who],
      );
      check(words, !JSON.stringify(answer).includes('"isError":true'));
    };
    step("both ask");
    await asks(0, "Feet or meters?", true);
    await asks(1, "Which chart do the depths come from?", true);
    const both = ["Feet or meters", "Which chart"];
    await says("one row on Home has both questions", both, []);
    await page.setViewportSize({ width: 390, height: 844 });
    await row.first().scrollIntoViewIfNeeded();
    await shot("asked-two");

    step("opens the issue and answers nobody");
    await page.goto(`${base}/${repo}/issues/${String(number)}`);
    await page.getByText("Which chart do the depths").first().waitFor();
    await page.waitForTimeout(3_000);
    await says("opened and not answered, both still stand", both, []);

    step("one takes its own back");
    await asks(1, "Found it: the harbor's own.", false);
    await says("the other's still stands", ["Feet or meters"], ["Which chart"]);
    await shot("asked-one");

    step("the person answers");
    await api(
      "POST",
      `/api/v3/repos/${repo}/issues/${String(number)}/comments`,
      { body: "Meters." },
    );
    let left = 1;
    for (let i = 0; i < 20 && left > 0; i++) {
      await page.waitForTimeout(1_000);
      await page.goto(base + "/", { waitUntil: "domcontentloaded" });
      left = await row.count();
    }
    check("answered, nobody waits there", left === 0, left);
  } finally {
    step("takes away what was made");
    // Each by itself: one that fails leaves the rest to go.
    for (const name of made) {
      const { status } = await w.api("POST", `/users/${login}/${name}/retire`);
      check(`${name} is retired`, status < 300, status);
    }
    const { status } = await w.api("DELETE", `/repos/${repo}`);
    check(`${repo} is gone`, status < 300, status);
  }
}
