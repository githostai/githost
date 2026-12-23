// What the login box's two reads share: the organization asked about, and how they answer.
import { HttpError } from "@githost/lib/http-error";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

/** The organization the page is for (`org`, its id); undefined for none. */
export function orgOf(url: URL): number | undefined {
  const id = Number(url.searchParams.get("org") ?? "");
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** `read`'s answer as JSON, a refusal with its own status. */
export async function answered(read: () => Promise<object>): Promise<Response> {
  try {
    return json(200, await read());
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
}
