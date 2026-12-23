// A GitHub repository's issues copied here (githost#605), against GitHub itself: a small public repository, no
// token. The page before, the wrong name said on the form, the copy while it runs and after, the repository's
// front page, and a copied conversation, whose people and @names lead to GitHub.
//
//   LOOK_OUT=<folder> node scripts/look.ts --walk scripts/walk-copy-from-github.ts
//
// It takes about 7 of the 60 requests an hour that GitHub answers without a token, so it's run by hand.
import type { Walk } from "./look.ts";

const FROM = "sindresorhus/onetime";
const NAME = "copied-here";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, shot, check, seed } = w;
  page.setDefaultTimeout(30_000);
  const ask = (method: string, path: string, body?: unknown) =>
    fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const both = async (name: string): Promise<void> => {
    await shot(name, true);
    await page.setViewportSize({ width: 390, height: 844 });
    const over = await page.evaluate<number>(
      "document.documentElement.scrollWidth - window.innerWidth",
    );
    check(`${name} fits a phone`, over <= 0, over);
    await shot(name + "-390", true);
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const made = await ask("POST", "/api/v3/orgs/harbor/repos", { name: NAME });
  check("a repository to copy into", made.status === 201, made.status);
  const repo = `/harbor/${NAME}`;

  await page.goto(`${base}${repo}/import`);
  await both("before");
  await page.fill("#gi-repo", "sindresorhus/no-such-repository-here");
  await page.click("button[value=start]");
  await page.getByText(/no such repository/).waitFor();
  await both("refused");

  await page.fill("#gi-repo", FROM);
  await page.click("button[value=start]");
  await page.waitForLoadState();
  await both("running");
  await page
    .getByRole("heading", { name: "What came" })
    .waitFor({ timeout: 90_000 });
  await page.reload();
  await both("done");

  await page.goto(base + repo);
  await both("front");
  const list = (await (
    await ask("GET", `/api/v3/repos${repo}/issues?state=all&per_page=100`)
  ).json()) as {
    number: number;
    comments: number;
    user: { login: string; type: string };
  }[];
  check("issues came", list.length > 0, list.length);
  check(
    "each by somebody on GitHub",
    list.every(
      (i) => i.user.type === "Mannequin" && i.user.login.endsWith(" on GitHub"),
    ),
    list[0]?.user,
  );
  const longest = list.reduce((a, b) => (b.comments > a.comments ? b : a));
  await page.goto(`${base}${repo}/issues/${String(longest.number)}`);
  await both("conversation");
  await page.goto(`${base}${repo}/issues?q=is%3Aissue`);
  await both("list");
  const heard = (await (await ask("GET", "/api/v3/notifications")).json()) as {
    repository: { name: string };
  }[];
  check(
    "nobody was notified",
    heard.every((n) => n.repository.name !== NAME),
  );
}
