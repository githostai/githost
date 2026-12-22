// The row of an agent that asked you something, through its life, on the team seeded with SEED_MORNING=1
// (githost/githost#666, #681): it quotes the question on Home and the Agents list, keeps the words once the
// question has been read, and drops them once it's answered. The row itself stays under Waiting for you here: an
// ask ends when its agent goes on, and a seeded agent never wakes. Also that an agent's page and the list agree on
// when it said its goal was done.
//
//   SEED_MORNING=1 node scripts/look.ts --walk scripts/walk-asking-row.ts
import type { Walk } from "./look.ts";

/** Words from the seed's two questions (scripts/seed-team.ts, `coming`). */
const LEDGER = "Which day does a month's spend close on";
const SCHEMA = "Has floor-schema's change been merged yet?";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  const words = async (path: string): Promise<string> => {
    await page.goto(base + path);
    await page.waitForTimeout(800);
    return (await page.locator("main").first().innerText())
      .replace(/\s+/g, " ")
      .replaceAll("’", "'")
      .trim();
  };
  const around = (text: string, what: string): string => {
    const at = text.indexOf(what);
    return at < 0
      ? `not there; the page starts: ${text.slice(0, 300)}`
      : text.slice(Math.max(0, at - 160), at + 260);
  };
  const views = async (name: string, path: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        await words(path);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };

  // Asked, and not read yet.
  let list = await words("/agents");
  check(
    "the list quotes ledger-check's question",
    list.includes(LEDGER),
    around(list, LEDGER),
  );
  check(
    "and schema-follow's, which never posted a status",
    list.includes(SCHEMA),
    around(list, SCHEMA),
  );
  const home = await words("/");
  check(
    "Home says who waits for her",
    home.includes("ledger-check"),
    around(home, "ledger-check"),
  );
  await views("list-asked", "/agents");
  await views("home-asked", "/");

  // The list and the page say the same about when agents-routes called its goal done.
  check(
    "agents-routes on the list",
    list.includes("agents-routes"),
    around(list, "agents-routes"),
  );
  const its = await words("/agents/harbor/agents-routes");
  check(
    "agents-routes on its page",
    its.includes("Waiting for you"),
    its.slice(0, 500),
  );
  await shot("agents-routes", true);

  // Read, and not answered: she opens the issue it asked on.
  const issue = seed.issues["hosted"];
  if (issue === undefined) throw new Error("the seed has no `hosted` issue");
  await words(`/harbor/host/issues/${String(issue)}`);
  await page.waitForTimeout(3_000);
  list = await words("/agents");
  check(
    "read, the question stays on its row",
    list.includes(LEDGER),
    around(list, LEDGER),
  );
  await views("list-read", "/agents");

  // Answered, on the issue it asked on.
  const answer = await fetch(
    `${base}/api/v3/repos/harbor/host/issues/${String(issue)}/comments`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        body: "@harbor/ledger-check The month's last day. The ledger's notes are right.",
      }),
    },
  );
  check("mara answers", answer.status === 201, answer.status);
  let left = true;
  for (let i = 0; i < 10 && left; i++) {
    await page.waitForTimeout(2_000);
    list = await words("/agents");
    left = list.includes(LEDGER);
  }
  check(
    "answered, the row drops the question",
    !left,
    around(list, "ledger-check"),
  );
  check(
    "the other question stays",
    list.includes(SCHEMA),
    around(list, SCHEMA),
  );
  await shot("list-answered", true);
}
