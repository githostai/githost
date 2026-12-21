// Anthropic's API as the suite's Workers reach it (vitest.config.ts): GET /v1/models takes a made-up key,
// refuses one with "refused" in it, quoting it, and is away for one with "away", and slow for one with "slow".
const CLAUDE_API = "https://claude.example.test";

/** Its answer to a request for it, or undefined for one to anywhere else. */
function claudeAnswer(req: Request): Response | Promise<Response> | undefined {
  const url = new URL(req.url);
  if (url.origin !== CLAUDE_API) return undefined;
  const key = req.headers.get("x-api-key") ?? "";
  if (url.pathname !== "/v1/models" || !key.startsWith("sk-ant-stand-in-"))
    throw new Error(`Anthropic's stand-in was sent ${req.method} ${req.url}`);
  const error = (status: number, type: string, message: string): Response =>
    Response.json({ type: "error", error: { type, message } }, { status });
  if (key.includes("refused"))
    return error(401, "authentication_error", `invalid x-api-key ${key}`);
  if (key.includes("away")) return error(529, "overloaded_error", "Overloaded");
  const taken = Response.json({ data: [], has_more: false });
  return key.includes("slow")
    ? new Promise((done) => setTimeout(() => done(taken), 1_000))
    : taken;
}

export { CLAUDE_API, claudeAnswer };
