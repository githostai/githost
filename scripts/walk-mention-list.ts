// The list after an @ in a comment, on a team of forty (githost/githost#1122): your own agent says what you asked it for,
// the list says when there are more, and a word that finds nobody says that, until the word is over.
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 node scripts/look.ts --walk scripts/walk-mention-list.ts
import type { Walk } from "./look.ts";

export const minutes = 14;
const REPO = "harbor/host";
const JOB = "Give every boat a picture on the boats page";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const api = async (method: string, path: string, body: unknown) => {
    const r = await fetch(`${base}/api/v3${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    check(`${method} ${path}`, r.ok, r.status);
    const answer: unknown = await r.json().catch(() => undefined);
    return answer;
  };
  await api("POST", "/user/agents", {
    name: "boat-pictures",
    repositories: [REPO],
    role: "write",
  });
  await api("PUT", "/users/mara/boat-pictures/goal", { sentence: JOB });
  const made = await api("POST", `/repos/${REPO}/issues`, {
    title: "Two boats came in this week",
    body: "Heron and Little Auk are new. They need to go on the boats page.",
  });
  const number = String(Reflect.get(Object(made), "number"));

  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`${base}/${REPO}/issues/${number}`);
      const text = page.locator("[data-md-people] textarea").last();
      const list = page.locator(".suggest-first:not([hidden])");
      const at = `${String(width)}-${scheme}`;
      const typed = async (words: string): Promise<string> => {
        await text.fill("");
        await text.click();
        await page.keyboard.type(words, { delay: 30 });
        await list
          .waitFor({ state: "visible", timeout: 10_000 })
          .catch(() => undefined);
        await page.waitForTimeout(700);
        return (await list.count()) === 0 ? "" : await list.innerText();
      };
      const pictures = await typed("@picture");
      check(
        "your own agent says what you asked it for",
        pictures.includes(JOB),
        pictures,
      );
      await shot(`mention-name-${at}`);
      const all = await typed("@");
      check("your own agent is in the first list", all.includes(JOB), all);
      check(
        "the list says there are more",
        all.includes("Type to find more"),
        all.slice(-200),
      );
      await list.getByText("Type to find more").scrollIntoViewIfNeeded();
      await shot(`mention-more-${at}`);
      const none = await typed("@photo");
      check(
        "a word that finds nobody says so",
        none.includes("Nobody found here for “photo”"),
        none,
      );
      await shot(`mention-nobody-${at}`);
      await page.keyboard.type(" of the boats");
      await page.waitForTimeout(500);
      check(
        "and goes once the word is over",
        (await list.count()) === 0,
        await text.inputValue(),
      );
      await typed("@photo");
      await page.keyboard.press("Escape");
      check(
        "Escape closes it, and keeps what's typed",
        (await list.count()) === 0 && (await text.inputValue()) === "@photo",
        await text.inputValue(),
      );
      await typed("@photo");
      await page.keyboard.press("Enter");
      check(
        "Enter is a new line there",
        (await text.inputValue()) === "@photo\n",
        await text.inputValue(),
      );
    }
  }
}
