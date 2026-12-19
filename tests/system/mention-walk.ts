import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
const BASE = `http://127.0.0.1:${String(await servePort(""))}`;
const idp = await claimIdp(BASE, ["rhea"]);
const code = randomBytes(24).toString("base64url");
const serve = spawn(process.execPath, ["scripts/serve-system.ts"], { cwd: join(import.meta.dirname, "../.."), env: { ...process.env, ...idp.env, PORT: new URL(BASE).port, ACCEPTANCE_TOKEN: "t" + code, ADMIN_CLAIM: code }, stdio: ["ignore", "pipe", "pipe"] });
const errs: string[] = [];
createInterface({ input: serve.stderr }).on("line", (l) => { errs.push(l); });
const ready = await new Promise<boolean>((r) => { createInterface({ input: serve.stdout }).on("line", (l) => { if (l.includes("ready")) r(true); }); serve.on("exit", () => { r(false); }); });
if (!ready) { console.log(errs.slice(-30).join("\n")); process.exit(1); }
let bad = 0;
const check = (what: string, ok: boolean, saw?: unknown) => { if (!ok) bad++; console.log("WALK " + (ok ? "ok   " : "FAIL ") + what + (saw === undefined ? "" : "  " + JSON.stringify(saw))); };
const part = async (what: string, f: () => Promise<void>) => { try { await f(); } catch (e) { check(what + " ran to its end", false, String((e as Error).message).slice(0, 400)); } };
try {
  const { token } = await claimFirstAdminSession(BASE, code, "rhea");
  const api = async (m: string, p: string, body?: unknown): Promise<any> => {
    const r = await fetch(BASE + (p.startsWith("/api") ? p : "/api/v3" + p), { method: m, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const t = await r.text(); if (!r.ok) throw new Error(`${m} ${p} ${r.status} ${t.slice(0, 300)}`); return t === "" ? null : JSON.parse(t);
  };
  await api("POST", "/user/repos", { name: "harbor", auto_init: true, private: false });
  await api("POST", "/repos/rhea/harbor/issues", { title: "Berth booking opens to ferries" });
  const tool = async (name: string, args: unknown): Promise<any> => {
    const r = await fetch(BASE + "/mcp", { method: "POST", headers: { Authorization: "Bearer " + token, accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }) });
    const t = await r.text(); const j = JSON.parse(t.startsWith("{") ? t : (/^data: (.*)$/m.exec(t)?.[1] ?? "{}")); if (j.result?.structuredContent === undefined) throw new Error(name + " " + t.slice(0, 300)); return j.result.structuredContent;
  };
  const H = "/repos/rhea/harbor", rest = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const body = await api("POST", H + "/issues", { title: "From a body", body: "Saffron wording, as #1 says." });
  const talk = await api("POST", H + "/issues", { title: "From a comment", body: "Nothing named." });
  const said = await api("POST", `${H}/issues/${talk.number}/comments`, { body: "Cobalt wording, as #1 says." });
  await api("POST", "/user/repos", { name: "cellar", auto_init: true, private: true });
  await api("POST", "/repos/rhea/cellar/issues", { title: "From elsewhere", body: "Walnut wording, as rhea/harbor#1 says." });
  await rest(6000);
  // Everywhere a reader can meet the words: the tool's timeline, the REST timeline and events, the feed, the page.
  const read = async () => {
    const t = await tool("issue", { repo: "rhea/harbor", number: 1 });
    const other: Record<string, string> = {};
    for (const p of [`${H}/issues/1/timeline`, `${H}/issues/1/events`, `${H}/events`, "/users/rhea/events"]) { try { other[p] = JSON.stringify(await api("GET", p)); } catch (e) { other[p] = "ERR " + String((e as Error).message).slice(0, 120); } }
    const of = (n: number) => JSON.stringify(t).includes(`"number":${n},`) ? t.timeline.items.map((i: any) => i.source).filter((x: any) => x?.number === n && x.repo === "rhea/harbor").map((x: any) => x.sentence ?? null) : [];
    return { tool: JSON.stringify(t), body: of(body.number), comment: of(talk.number), other };
  };
  const where = (r: any, word: string) => [...(r.tool.includes(word) ? ["issue tool"] : []), ...Object.entries(r.other).filter(([, v]) => (v as string).includes(word)).map(([k]) => k)];
  await part("as written", async () => { const r = await read(); check("the issue's timeline quotes both sentences", r.body[0]?.includes("Saffron") && r.comment[0]?.includes("Cobalt"), [r.body, r.comment]); console.log("WALK note feeds " + JSON.stringify(Object.entries(r.other).map(([k, v]) => [k, (v as string).slice(0, 60)]))); });
  await part("after an edit", async () => {
    await api("PATCH", `${H}/issues/${body.number}`, { body: "Plain wording, as #1 says." }); await api("PATCH", `${H}/issues/comments/${said.id}`, { body: "Mild wording, as #1 says." }); await rest(5000);
    const r = await read(); check("it quotes the new sentences", r.body[0]?.includes("Plain") && r.comment[0]?.includes("Mild"), [r.body, r.comment]);
    const feed = (w: string) => where(r, w).filter((p) => !p.endsWith("/events") || p.includes("/issues/")); check("and neither old one", feed("Saffron").length + feed("Cobalt").length === 0, { saffron: where(r, "Saffron"), cobalt: where(r, "Cobalt") });
  });
  await part("after the names are edited out, and the comment deleted", async () => {
    await api("PATCH", `${H}/issues/${body.number}`, { body: "Names nothing now." }); await api("DELETE", `${H}/issues/comments/${said.id}`); await rest(5000);
    const r = await read(); check("the mentions stay, with no sentence", r.body.length === 1 && r.body[0] === null && r.comment.length === 1 && r.comment[0] === null, [r.body, r.comment]);
    check("and no old word is left on the timeline", !/Saffron|Cobalt|Plain|Mild/.test(r.tool), { at: ["Saffron", "Cobalt", "Plain", "Mild"].map((w) => [w, where(r, w)]) });
  });
  await part("another repository's issue", async () => { const r = await read(); check("is named by title, never by its sentence", r.tool.includes("From elsewhere") && !r.tool.includes("Walnut"), where(r, "Walnut")); });
} catch (e) { bad++; console.log("WALK STOPPED " + String((e as Error).stack).slice(0, 900)); }
finally { serve.kill("SIGTERM"); await idp.close().catch(() => {}); }
console.log(bad === 0 ? "WALK passed" : `WALK ${bad} failed`); process.exitCode = bad === 0 ? 0 : 1; setTimeout(() => process.exit(), 8000).unref();
