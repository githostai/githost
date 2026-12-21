// An organization's Agents tab as its members and everyone else see it (githost/githost#258), walked on a
// served githost signed in as mara on the seeded team (scripts/look.ts --walk). harbor/host is made public and
// shows everyone what agents say about it; two new harbor agents say what they're on, one about host and one
// about harbor/program, which stays private. mara, a member, sees the whole list; ines, signed in with no role,
// and somebody signed out see only what was said about host. Before host is public, an outsider is told
// plainly there's nothing to show. Each at 390 and 1440, light and dark. Only made-up people and work.
import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";

type J = Record<string, unknown>;
const ORG = "harbor";
const TAB = `/orgs/${ORG}/agents`;

export default async function walk(w: Walk): Promise<void> {
  const { page, context, base, shot, check, seed } = w;
  page.setDefaultTimeout(45_000);
  const main = async (): Promise<string> =>
    (await page.locator("main").innerText()).replace(/\s+/g, " ");
  const four = async (name: string): Promise<void> => {
    for (const width of [1440, 390])
      for (const colorScheme of ["light", "dark"] as const) {
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme });
        await shot(`${name}-${String(width)}-${colorScheme}`, true);
        const over = await page.evaluate(
          "document.documentElement.scrollWidth - innerWidth",
        );
        check(`${name} fits ${String(width)}`, Number(over) <= 0, over);
      }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
  };
  const open = async (path: string): Promise<void> => {
    const r = await page.goto(base + path);
    check(`${path} opens`, r?.status() === 200, r?.status());
  };
  const says = async (what: string, re: RegExp, not = false): Promise<void> => {
    const text = await main();
    check(what, re.test(text) !== not, text.slice(0, 900));
  };
  const api = async (
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ status: number; body: J }> => {
    const r = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    return {
      status: r.status,
      body: text === "" ? {} : (JSON.parse(text) as J),
    };
  };

  // Whose session the page carries: mara's, ines's or nobody's.
  const url = new URL(base);
  const maras = (await context.cookies(base)).find(
    (c) => c.name === "githost_session",
  );
  if (maras === undefined) throw new Error("mara has no session cookie");
  const as = async (value: string | undefined): Promise<void> => {
    await context.clearCookies({ name: "githost_session" });
    if (value !== undefined)
      await context.addCookies([
        { name: "githost_session", value, domain: url.hostname, path: "/" },
      ]);
  };
  await api("PUT", "/api/admin/accounts/ines", seed.token, { token: false });
  const link = await api("POST", "/api/admin/signin/links", seed.session, {
    login: "ines",
  });
  const ines = await signInByLink(
    base,
    String(link.body["url"]),
    "ines",
    "ines",
  );

  // 1. Before anything of harbor's is public: an outsider is told there's nothing, and why.
  await as(ines.session);
  await open(TAB);
  await says(
    "nothing to show, plainly",
    /Nothing from harbor's agents to show/,
  );
  await says(
    "members see all of them",
    /harbor's members see all of its agents/,
  );
  await four("org-agents-outsider-empty");

  // 2. host goes public and shows its agents; two agents say what they're on.
  const pub = await api("PATCH", `/api/v3/repos/${ORG}/host`, seed.token, {
    private: false,
  });
  check("host is public", pub.status === 200, pub.body);
  const shows = await api("PATCH", `/api/v3/repos/${ORG}/host`, seed.token, {
    public_agent_statuses: true,
  });
  check("host shows its agents", shows.status === 200, shows.body);
  const issue = Object.values(seed.issues)[0] ?? 1;
  const speak = async (name: string, repo: string, text: string) => {
    const made = await api("POST", `/api/v3/orgs/${ORG}/agents`, seed.token, {
      name,
      grant: {
        permissions: { contents: "write", issues: "write" },
        repositories: [`${ORG}/${repo}`],
      },
    });
    check(`mara makes ${name}`, made.status === 201, made.body);
    const said = await api(
      "POST",
      "/api/v3/user/statuses",
      String(made.body["token"]),
      { text },
    );
    check(`${name} says what it's on`, said.status === 201, said.body);
  };
  await speak(
    "lantern",
    "program",
    "Writing down what the private plan costs (harbor/program#1)",
  );
  await speak(
    "beacon",
    "host",
    `Making the queue page read well on a phone (harbor/host#${String(issue)})`,
  );

  // 3. mara, a member: everything, both agents among them.
  await as(maras.value);
  await open(TAB);
  await says("mara sees beacon", /beacon/);
  await says("mara sees lantern", /lantern/);
  await four("org-agents-member");

  // 4. ines, signed in with no role: beacon's words about host, nothing about program.
  await as(ines.session);
  await open(TAB);
  await says("ines sees what beacon said", /queue page read well on a phone/);
  await says("ines doesn't see lantern", /lantern|private plan/, true);
  await says("ines isn't offered managing", /Manage agents/, true);
  await says("ines isn't waited on", /Waiting for you/, true);
  await four("org-agents-outsider");

  // 5. Signed out: the same, and an offer to sign in.
  await as(undefined);
  await open(TAB);
  await says(
    "signed out sees what beacon said",
    /queue page read well on a phone/,
  );
  await says("signed out doesn't see lantern", /lantern|private plan/, true);
  await says("signed out is offered sign-in", /sign in/i);
  await four("org-agents-signed-out");
  await as(maras.value);
}
