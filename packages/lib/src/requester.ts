// Who sent a request, as Cloudflare says: shown to a person deciding whether to let a device or a computer in.

/**
 * Where a request came from, as Cloudflare says: its address, rough place and user-agent. `near` is
 * the place at its roughest, the city and the country's code, for what's kept a while.
 */
function requester(request: Request): {
  ip: string;
  place: string;
  near: string;
  agent: string;
} {
  const cf: unknown = Reflect.get(request, "cf");
  const field = (name: string): string => {
    const v: unknown =
      typeof cf === "object" && cf !== null ? Reflect.get(cf, name) : undefined;
    return typeof v === "string" ? v : "";
  };
  const joined = (...names: string[]): string =>
    names
      .map(field)
      .filter((p) => p !== "")
      .join(", ");
  return {
    ip: request.headers.get("CF-Connecting-IP") ?? "",
    place: joined("city", "region", "country"),
    near: joined("city", "country"),
    agent: (request.headers.get("User-Agent") ?? "").slice(0, 256),
  };
}

export { requester };
