import { signInByLink } from "../tests/signin/claim.ts";
import type { Walk } from "./look.ts";
const IDENTITY = "nadia";
export default async function stranger(w: Walk): Promise<void> {
  const api = async (token: string, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const r = await fetch(w.base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const t = await r.text();
    console.log(method, path, r.status, t.slice(0, 160));
    return t.startsWith("{") ? (JSON.parse(t) as Record<string, unknown>) : {};
  };
  await api(w.seed.token, "POST", "/api/v3/admin/users", { login: "nadia" });
  const link = await api(w.seed.session, "POST", "/api/admin/signin/links", { login: "nadia" });
  const nadia = (await signInByLink(w.base, String(link["url"]), "nadia", IDENTITY)).token;
  await api(nadia, "POST", "/api/v3/user/repos", { name: "maps", private: false });
  for (const name of ["scout", "spender"]) {
    await api(nadia, "POST", "/api/v3/user/agents", { name });
    await api(nadia, "PUT", `/api/v3/repos/nadia/maps/collaborators/nadia%2F${name}`, { permission: "push" });
  }
  await api(nadia, "PUT", "/api/v3/users/nadia%2Fspender/budget", { budget_usd: 5, was_usd: null });
  const p = w.page;
  const text = async (): Promise<string> => (await p.locator("main").innerText()).replace(/\s+/g, " ");
  const seen: string[] = [];
  for (const name of ["scout", "spender"]) {
    await p.goto(`${w.base}/agents/nadia/${name}`);
    await w.shot(`agent-${name}`, true);
    seen.push((await text()).replaceAll(name, "X"));
  }
  w.check("a stranger sees the two agents' pages alike", seen[0] === seen[1], seen);
  w.check("the box says it before sending", /may not read this right away/.test(seen[0] ?? ""), seen[0]);
  const box = p.locator("textarea[data-write]");
  if ((await box.count()) > 0) {
    await box.fill("Could you look at the tiles?");
    await p.locator('button[value="message"]').click();
    await p.waitForLoadState();
    await w.shot("sent", true);
    w.check("and after", /may not read it right away/.test(await text()), await text());
  }
  await p.goto(`${w.base}/notifications/new?to=nadia/scout`);
  await w.shot("new-message", true);
  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto(`${w.base}/agents/nadia/scout`);
  await w.shot("agent-phone", true);
}
