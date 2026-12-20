// The engine client's reading of a refused grant (engine-client.ts).
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";

/**
 * The engine's answer, thrown as its failure (502) when it refused the call's grant: a 401, or a 403
 * of a `grant-` type. The Repo signed that grant after letting the caller in, so the refusal is never
 * the caller's: passed on as it came, a signed-out reader's page said "not found" of a commit that's
 * there. The engine logs which grant and why.
 */
export async function granted(res: Response): Promise<Response> {
  if (res.status !== 401 && res.status !== 403) return res;
  const e = await fromHttpErrorResponse(res.clone());
  if (res.status === 403 && e.type?.startsWith("grant-") !== true) return res;
  await res.body?.cancel();
  throw new HttpError({
    status: 502,
    type: "engine-grant",
    message: "The engine refused githost's own grant for this",
  });
}
