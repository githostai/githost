// What was decided on a long conversation, found without reading it (githost#901): six comments pinned to the top of an
// issue of 60, one of them changed by a later one, on a phone and a wide window, light and dark. Signed in as mara on the
// seeded team (scripts/look.ts --walk), with ines and an agent deciding. Only made-up people and words.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

const HOST = "harbor/host";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const answer = (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<Response> =>
    fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const send = async <T>(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<T> => {
    const r = await answer(method, path, token, body);
    const text = await r.text();
    if (!r.ok)
      throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return (text === "" ? null : JSON.parse(text)) as T;
  };
  await send("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await send<{ url: string }>(
    "POST",
    "/api/admin/signin/links",
    seed.session,
    { login: "ines" },
  );
  const ines = (await signInByLink(base, link.url, "ines", "ines")).token;
  await send("PUT", "/api/admin/orgs/harbor/members/ines", seed.token, {
    role: "owner",
  });
  const agents = Object.values(seed.agents).slice(0, 8);
  const lead = seed.agents["harbor/lead"] ?? ines;
  const issues = `/api/v3/repos/${HOST}/issues`;
  const issue = await send<{ number: number }>("POST", issues, ines, {
    title:
      "Which numbers the review list shows, and when it opens to everybody",
    body: "Opening the list takes two seconds on our largest repository. We have to choose what it counts, how it's stored and when people get it.",
  });
  const at = `${base}/${HOST}/issues/${String(issue.number)}`;
  const say = async (token: string, body: string): Promise<number> =>
    (
      await send<{ id: number }>(
        "POST",
        `${issues}/${String(issue.number)}/comments`,
        token,
        { body },
      )
    ).id;
  const pin = (id: number, token: string, method = "PUT") =>
    answer(method, `${issues}/comments/${String(id)}/pin`, token);
  const talk = async (n: number): Promise<void> => {
    for (let i = 0; i < n; i++)
      await say(
        agents[i % agents.length] ?? ines,
        "Measured it again on this morning's copy. Nothing moved by more than a few milliseconds, so I've left it as it was.",
      );
  };

  await talk(24);
  const decided: number[] = [];
  const decide = async (token: string, body: string): Promise<number> => {
    const id = await say(token, body);
    decided.push(id);
    const r = await pin(id, seed.token);
    check(`pinned ${String(decided.length)}`, r.status === 200, r.status);
    await talk(4);
    return id;
  };
  await decide(
    ines,
    "**The list counts open reviews only.** Closed ones are a filter away, and counting both made the number useless: 1,900 on a repository with 12 to look at.\n\nI looked at what people open from it over a week. 94% were open, and the rest were reached from the pull request.\n\n| | Before | After |\n|---|---|---|\n| 2,000 rows | 180 ms | 34 ms |\n| 40,000 rows | 1,900 ms | 36 ms |",
  );
  const friday = await decide(ines, "We ship it to everybody on Friday.");
  await decide(
    lead,
    "The count is kept beside the repository, and each write changes it.\n\n- A merge takes one off.\n- A reopen puts it back.\n- A nightly pass corrects it, and says so in the log if it had to.\n\nWe tried counting on read first. It was right, and it took 400 ms.",
  );
  await decide(ines, "Undated rows go last. We don't guess a date for them.");
  await decide(
    lead,
    "Names wrap under 360 px and dates don't. ines tried both on a phone, and a wrapped date was read as two dates.\n\nThe drawings are in the pull request.",
  );
  await decide(
    ines,
    `**We ship on Monday, not Friday.** This changes [what I said before](${at}#issuecomment-${String(friday)}): the nightly pass has to run over a weekend first.\n\nEverything else about the launch stays: everybody gets it at once, with no switch.`,
  );
  await talk(20);

  const calls = async (): Promise<string | undefined> =>
    (await page.request.get(at)).headers()["x-githost-web-subrequests"];
  const six = await calls();
  await page.goto(at);
  const rows = page.locator(".pinned-one");
  check("six are listed", (await rows.count()) === 6, await rows.count());
  const texts = (await rows.allInnerTexts()).map((t) =>
    t.replace(/\s+/g, " ").trim(),
  );
  check(
    "oldest first",
    texts[0]?.includes("open reviews only") === true &&
      texts[5]?.includes("Monday") === true,
    texts.map((t) => t.slice(0, 60)),
  );
  check(
    "the one that was changed says so, and only that one",
    texts.map((t) => t.includes("A later one refers to this")).join() ===
      "false,true,false,false,false,false",
  );
  for (const width of [1440, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      const wide = await page.evaluate<number>(
        "document.documentElement.scrollWidth - innerWidth",
      );
      check(`fits ${String(width)}`, wide <= 0, wide);
      for (const [name, to] of [
        ["top", "body"],
        ["list", "#pinned"],
      ] as const) {
        await page.evaluate(`document.querySelector("${to}").scrollIntoView()`);
        await shot(`pinned-${name}-${String(width)}-${colorScheme}`);
      }
    }
  const tall = await page.evaluate<number>(
    `document.getElementById("pinned").getBoundingClientRect().height`,
  );
  check("six are within two phone screens", tall < 1800, Math.round(tall));

  // The rest of one is a press away, with the keyboard too, and its place is a link away.
  const first = rows.first();
  await first.locator("summary").focus();
  await page.keyboard.press("Enter");
  check("a press opens the rest", await first.locator("table").isVisible());
  await page.emulateMedia({ colorScheme: "light" });
  await shot("pinned-open-390-light");
  await page.setViewportSize({ width: 1440, height: 900 });
  await shot("pinned-open-1440-light");
  await first.locator(".pinned-by > a").click();
  await page.waitForTimeout(500);
  const place = await page.evaluate<number>(
    `document.getElementById("issuecomment-${String(decided[0])}")?.getBoundingClientRect().top ?? -1`,
  );
  check("its time opens it in its place", place > -2 && place < 700, place);
  await shot("pinned-place-1440-light");

  // Unpinned and pinned again from the ⋯ menu.
  const mine = page.locator(`#issuecomment-${String(decided[0])}`);
  await mine
    .locator(".comment-menu summary, .comment-menu button")
    .first()
    .click();
  await shot("pinned-menu-1440-light");
  await mine.getByRole("button", { name: "Unpin" }).click();
  await page.waitForLoadState();
  check("unpinned", (await page.locator(".pinned-one").count()) === 5);
  check("no more calls without it", six === (await calls()), six);

  // On a pull request too, where the conversation has reviews in it.
  const pull = Object.values(seed.pulls)[0];
  if (pull === undefined) return check("a seeded pull request", false);
  const said = await send<{ id: number }>(
    "POST",
    `${issues}/${String(pull)}/comments`,
    lead,
    {
      body: "**Merge this before the index, not after.** The index is built from the column this adds, and building it first would leave it empty.\n\nI tried both orders on the copy.",
    },
  );
  check("pinned on a pull request", (await pin(said.id, seed.token)).ok);
  await page.goto(`${base}/${HOST}/pull/${String(pull)}`);
  await page.locator("#pinned").scrollIntoViewIfNeeded();
  check("listed there", (await page.locator(".pinned-one").count()) >= 1);
  await shot("pinned-pull-1440-light");
}
