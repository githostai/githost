// A throwaway, not for main: Home for somebody with two agents and no Project, one of them mentioning her, and
// for mara, who leads one lead with everybody else under it, then four. Only made-up people and work.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

export default async function walk({ page, context, base, seed, shot, check }: Walk): Promise<void> {
  const ask = async (method: string, path: string, token: string, body?: unknown) =>
    fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const send = async (method: string, path: string, token: string, body?: unknown): Promise<Record<string, unknown>> => {
    const r = await ask(method, path, token, body);
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path}: ${String(r.status)} ${text}`);
    return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>);
  };
  const home = async (name: string, has: readonly string[]): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
        await page.emulateMedia({ colorScheme });
        await page.goto(base + "/", { waitUntil: "load" });
        const text = (await page.locator("main").innerText()).replaceAll("\u00a0", " ");
        for (const words of has) check(`${name} says "${words}"`, text.includes(words), text.slice(0, 2500));
        const wide = await page.evaluate<number>("document.documentElement.scrollWidth - innerWidth");
        check(`${name} fits ${String(width)}`, wide <= 0, wide);
        // The first screen, for a reader who has never seen githost; then the whole page.
        await shot(`${name}-${String(width)}-${colorScheme}-first`);
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
      }
  };
  const goal = (agent: string, token: string, sentence: string) =>
    send("PUT", `/api/v3/users/${encodeURIComponent(agent)}/goal`, token, { sentence });

  await goal("harbor/lead", seed.token, "Anyone can run their own program on harbor without help from us");
  await home("one-lead", ["What your agents are working toward", "Anyone can run their own program"]);

  for (const name of ["design-chief", "keys-lead", "runner-cloud"]) {
    const r = await ask("POST", `/api/v3/users/${encodeURIComponent("harbor/" + name)}/reassign`, seed.token, { to: "mara" });
    check(`${name} is handed to mara`, r.ok, `${String(r.status)} ${await r.text()}`);
  }
  await goal("harbor/design-chief", seed.token, "Anyone can see at a glance how the work is going");
  await new Promise((done) => setTimeout(done, 5_000));
  await home("four-leads", ["lead", "design-chief"]);

  await send("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await send("POST", "/api/admin/signin/links", seed.session, { login: "ines" });
  const ines = await signInByLink(base, String(link["url"]), "ines", "ines");
  await send("POST", "/api/v3/user/repos", ines.token, { name: "recipes", private: true, auto_init: true });
  const grant = { permissions: { contents: "write", issues: "write", pull_requests: "write" }, repositories: ["ines/recipes"] };
  const agent = async (name: string) =>
    String((await send("POST", "/api/v3/user/agents", ines.token, { name, grant }))["token"]);
  const cook = await agent("cook");
  const tidy = await agent("tidy");
  await goal("ines/cook", ines.token, "Every recipe says how long it really takes");
  await goal("ines/tidy", ines.token, "Each ingredient is spelled one way everywhere");
  const issue = await send("POST", "/api/v3/repos/ines/recipes/issues", cook, {
    title: "How long a recipe takes",
    body: "Each recipe has one time today, and it leaves out the resting.",
  });
  const n = String(issue["number"]);
  await send("POST", "/api/v3/user/statuses", cook, {
    text: `Timing the bread recipes first, since resting hides the most there. Six of nine are done. On ines/recipes#${n}.`,
  });
  await send("POST", "/api/v3/user/statuses", tidy, {
    text: "Found 14 spellings of chili. Changing them all to one, and leaving quotes as they were written.",
  });
  await send("POST", `/api/v3/repos/ines/recipes/issues/${n}/comments`, cook, {
    body: "The times are in for six recipes.\n\n@ines I went with two times on each recipe, hands-on and total. If you'd rather have one, say which.",
  });
  for (let tries = 0; ; tries++) {
    const ready = await (await ask("GET", "/api/v3/user/ready", ines.token)).text();
    if (ready.includes("went with two times")) break;
    if (tries === 60) {
      check("the mention is ready, with its words", false, ready.slice(0, 600));
      break;
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  await context.addCookies([{ name: "githost_session", value: ines.session, url: base }]);
  await home("two-agents", ["Every recipe says how long", "I went with two times on each recipe", "Found 14 spellings"]);
  // Deleted, it isn't quoted any more.
  const comments = (await (await ask("GET", `/api/v3/repos/ines/recipes/issues/${n}/comments`, ines.token)).json()) as { id: number }[];
  await send("DELETE", `/api/v3/repos/ines/recipes/issues/comments/${String(comments[0]?.id)}`, cook);
  let gone = false;
  for (let tries = 0; tries < 40 && !gone; tries++) {
    await new Promise((done) => setTimeout(done, 500));
    gone = !(await (await ask("GET", "/api/v3/user/ready", ines.token)).text()).includes("went with two times");
  }
  check("a deleted mention isn't quoted", gone);
}
