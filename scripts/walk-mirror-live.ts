// Whether a private repository's mirror asks first, on a deployed githost, where the push leaves from a real Container
// (githost#1115): to a public repository of ours, where nothing may go, and to one that isn't there, where the key is
// refused. The key is made up, so nothing can be pushed anywhere. What the pages say at each step is printed.
//
//   LOOK_OUT=<folder> node scripts/live-here.ts scripts/walk-mirror-live.ts      (its forms; nothing leaves from there)
//   LOOK_OUT=<folder> GITHOST_WALK_TOKEN=… node scripts/live.ts --stand-in <login> scripts/walk-mirror-live.ts
//
// With SENT=basic the key is saved as a Basic sign-in, chosen by hand, and not as the form fills it in for github.com.
//
// Everything it makes is named walk-mirror-…, and goes at the end.
import type { LiveWalk } from "./live.ts";

export const minutes = 15;

const NAME = `walk-mirror-${Date.now().toString(36).slice(-5)}`;
const KEY = "MADE_UP_MIRROR_KEY";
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
  let keyPage: string | undefined;
  /** What it has made that has to go. */
  const left = { mirror: false };

  const stop = async (): Promise<void> => {
    await page.goto(`${settings}/mirror?confirm=remove`);
    await press(/^Stop mirroring/);
    await page.goto(`${settings}/mirror`);
    left.mirror = (await main.locator("#mi-remote").count()) === 0;
    check("the mirror is off", !left.mirror);
  };
  /** Mirror to `remote`, and what its page says once the push has ended. */
  const mirror = async (remote: string, as: string): Promise<string> => {
    await page.goto(`${settings}/mirror`);
    await page.fill("#mi-remote", remote);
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

    step("saves a made-up key and gives it to the mirror");
    await page.goto(`${settings}/keys/new?name=${KEY}`);
    await page.fill("#key-hosts", "github.com");
    await page.fill("#key-key", "not-a-real-key-made-up-for-a-walk");
    if (process.env["SENT"] === "basic") {
      await main.locator("details.key-more summary").click();
      await main.locator("input[name=how][value=basic]").check();
    }
    await shot("key-new", true);
    await press(/^Save$/);
    await page.waitForURL(/\/settings\/keys\/\d+/);
    keyPage = new URL(page.url()).pathname;
    await press(/^Let the mirror push with it/);
    await shot("key-give", true);
    await press(/^Let the mirror use/);
    check("it's the mirror's", /mirror may push with it/.test(await says()));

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
    check("missing: nothing tries again", !/tries again/i.test(missing));
    await told(MISSING, "missing");
    await stop();
  } finally {
    step("takes away what it made");
    if (left.mirror) await stop();
    if (keyPage !== undefined) {
      await page.goto(`${base}${keyPage}?confirm=remove`);
      await press(new RegExp(`^Remove ${KEY}`));
      const list = await page.goto(`${settings}/keys`);
      check(
        "the key is gone",
        list?.ok() === true &&
          !new RegExp(KEY).test(
            await main
              .locator("a")
              .allInnerTexts()
              .then((t) => t.join(" ")),
          ),
      );
    }
    if (made) {
      const gone = await api("DELETE", `/repos/${repo}`);
      check("the repository is deleted", gone.status === 204, gone.status);
    }
  }
}
