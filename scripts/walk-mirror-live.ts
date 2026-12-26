// Whether a private repository's mirror asks first, on a deployed githost, where the push leaves from a real Container
// (githost#1115): to a public repository of ours, where nothing may go, and to one that isn't there, where the key is
// refused, by that host and not by githost's own door for keys. The key is made up, so nothing can be pushed anywhere.
// What the pages say at each step is printed.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-mirror-live.ts      (its forms; nothing leaves from there)
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-mirror-live.ts
//
// Everything it makes is named walk-mirror-…, and goes at the end.
import type { LiveWalk } from "./live.ts";

export const minutes = 15;

const NAME = `walk-mirror-${Date.now().toString(36).slice(-5)}`;
const OPEN = "github.com/githostai/githost";
const MISSING = "github.com/githostai/nothing-is-here-1115";

const field = (v: unknown, name: string): unknown =>
  typeof v === "object" && v !== null ? Reflect.get(v, name) : undefined;
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

export default async function walk(w: LiveWalk): Promise<void> {
  const { page, base, api, step, check, shot } = w;
  page.setDefaultTimeout(45_000);
  const main = page.locator("main");
  const says = async (): Promise<string> => flat(await main.innerText());
  const press = async (name: RegExp): Promise<void> => {
    await main
      .getByRole("button", { name })
      .or(main.getByRole("link", { name }))
      .first()
      .click();
    await page.waitForLoadState("load");
  };
  const login = String(field((await api("GET", "/user")).body, "login"));
  const repo = `${login}/${NAME}`;
  const settings = `${base}/${repo}/settings`;
  let made = false;
  /** What it has made that has to go. */
  const left = { mirror: false };

  /** Stops the mirror, and removes the key that was pasted for it. */
  const stop = async (): Promise<void> => {
    await page.goto(`${settings}/mirror`);
    const key = main.locator('a[href*="/settings/keys/"]').first();
    const [name, at] = [await key.innerText(), await key.getAttribute("href")];
    await page.goto(`${settings}/mirror?confirm=remove`);
    await press(/^Stop mirroring/);
    const stopped = main.locator(".flash", { hasText: "Stopped." });
    check(
      "stopped: it names the key that's still saved",
      (await stopped.locator("a").allInnerTexts()).includes(name),
    );
    await page.goto(`${settings}/mirror`);
    left.mirror = (await main.locator("#mi-remote").count()) === 0;
    check("the mirror is off", !left.mirror);
    await page.goto(`${base}${String(at)}?confirm=remove`);
    await press(new RegExp(`^Remove ${name}`));
    await page.goto(`${settings}/keys`);
    check("the key is gone", !(await says()).includes(name));
  };
  /** Mirror to `remote`, and what its page says once the push has ended. */
  const mirror = async (remote: string, as: string): Promise<string> => {
    await page.goto(`${settings}/mirror`);
    await page.fill("#mi-remote", remote);
    await page.fill("#mi-paste", "not-a-real-key-made-up-for-a-walk");
    await shot(`${as}-form`, true);
    await press(/^Mirror it$/);
    left.mirror = true;
    let said = "";
    for (let i = 0; i < 40; i++) {
      await page.goto(`${settings}/mirror`);
      said = await says();
      if (!/on its way|Not pushed yet/.test(said)) break;
      await page.waitForTimeout(5_000);
    }
    const more = main.locator("details", { hasText: /^\s*Details/ }).first();
    if ((await more.count()) > 0) {
      await more.locator("summary").click();
      said = await says();
    }
    await shot(as, true);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(`${as}-390`, true);
    await page.setViewportSize({ width: 1280, height: 900 });
    console.log(`${as}: ${said.slice(said.indexOf("githost pushes"))}`);
    return said;
  };
  const told = async (remote: string, as: string): Promise<void> => {
    const line = main.locator("li", { hasText: `aren't reaching ${remote}` });
    for (let i = 0; i < 20; i++) {
      await page.goto(`${base}/notifications`);
      if ((await line.count()) > 0) break;
      await page.waitForTimeout(3_000);
    }
    check(`${as}: the notice came`, (await line.count()) === 1);
    if ((await line.count()) > 0)
      console.log(`${as}: ${flat(await line.first().innerText())}`);
    await shot(`${as}-notice`);
  };

  try {
    step("makes a private repository with a made-up file");
    const r = await api("POST", "/user/repos", {
      name: NAME,
      private: true,
      auto_init: true,
    });
    made = r.status === 201;
    check("the repository is made", made, r.status);

    step("mirrors to a public repository");
    const open = await mirror(OPEN, "public");
    const asked = /Anybody can read that repository on github\.com/.test(open);
    check("public: nothing was sent, and it says why", asked);
    if (!asked) return;
    check("public: nothing tries again", !/tries again/i.test(open));
    await told(OPEN, "public");
    await stop();

    step("mirrors to a repository that isn't there");
    const missing = await mirror(MISSING, "missing");
    check(
      "missing: the host itself refused the key",
      /github\.com refused the key/.test(missing) &&
        !/githost stopped the push/.test(missing),
    );
    check("missing: nothing tries again", !/tries again/i.test(missing));
    await told(MISSING, "missing");
    await stop();
  } finally {
    step("takes away what it made");
    if (left.mirror) await stop();
    if (made) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
  }
}
