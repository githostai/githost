// An issue you have open while others change its labels and who's assigned (githost/githost#1170): the sidebar keeps up, and
// a form you were filling in does only what you changed. Then the list after an @ (scripts/walk-mention-list.ts).
//
//   SEED_MORNING=1 SEED_TRIALS=0 SEED_TAIL=0 node scripts/look.ts --walk scripts/walk-changed-meanwhile.ts
import type { Walk } from "./look.ts";
import mentions from "./walk-mention-list.ts";

export const minutes = 20;
const REPO = "harbor/host";

export default async function walk(w: Walk): Promise<void> {
  const { page, base, seed, shot, check } = w;
  page.setDefaultTimeout(30_000);
  const api = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}/api/v3/repos/${REPO}/issues${path}`, {
      method,
      headers: {
        authorization: `Bearer ${seed.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    check(`${method} ${path}`, r.ok, r.status);
    const answer: unknown = await r.json().catch(() => undefined);
    return Object(answer) as Record<string, unknown>;
  };
  const made = await api("POST", "", { title: "The gate sticks" });
  const at = `/${String(made["number"])}`;
  await page.goto(`${base}/${REPO}/issues${at}`);
  const labels = page.locator("[data-live-part=side-labels]");
  const assignees = page.locator("[data-live-part=side-assignees]");
  await page.waitForTimeout(3_000);

  await api("POST", `${at}/labels`, { labels: ["bug"] });
  await api("POST", `${at}/assignees`, { assignees: ["harbor/tide-tables"] });
  // They may come one refresh apart.
  await labels.locator(".side-labels").waitFor({ timeout: 60_000 });
  await assignees.locator(".side-list").waitFor({ timeout: 60_000 });
  await page.waitForTimeout(1_000);
  check(
    "the open page shows the label and who's assigned",
    (await labels.locator(".side-labels").innerText()).includes("bug") &&
      (await assignees.locator(".side-list").innerText()).includes(
        "tide-tables",
      ),
    await assignees.innerText(),
  );
  await shot("meanwhile-kept-up-1440");

  // Now a form being filled in, while an agent assigns itself.
  await assignees.locator("summary").click();
  await assignees
    .locator("input[type=checkbox][value='harbor/notes-sweep']")
    .check();
  await api("POST", `${at}/assignees`, { assignees: ["harbor/floor-queue"] });
  await page.waitForTimeout(12_000);
  check(
    "what's being filled in stays",
    await assignees
      .locator("input[type=checkbox][value='harbor/notes-sweep']")
      .isChecked(),
  );
  await assignees.getByRole("button", { name: "Apply assignees" }).click();
  await page.waitForLoadState("load");
  const names = async (): Promise<string> => {
    const { assignees: all } = await api("GET", at);
    return (Array.isArray(all) ? all : [])
      .map((a: unknown) => String(Reflect.get(Object(a), "login")))
      .sort()
      .join(" ");
  };
  check(
    "whoever was assigned meanwhile still is",
    (await names()) ===
      "harbor/floor-queue harbor/notes-sweep harbor/tide-tables",
    await names(),
  );
  await shot("meanwhile-applied-1440");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(500);
  await shot("meanwhile-applied-390-dark", true);
  await page.emulateMedia({ colorScheme: "light" });

  // A comment just sent: whom it asked, and that it's on its way (githost/githost#1122).
  await page
    .locator("#comment-body")
    .fill("@harbor/tide-tables The gate sticks at low tide.");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  const heard = page.locator(".comment-heard").last();
  await heard.waitFor({ timeout: 60_000 });
  const said = await page.locator(".comment-who").last().innerText();
  check(
    "a comment says whom it asked, without a now",
    said.includes("to look") && !said.includes("to look now"),
    said,
  );
  await heard.scrollIntoViewIfNeeded();
  await page.waitForTimeout(1_500);
  await shot("comment-sent-390-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("comment-sent-390-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await mentions(w);
}
