/**
 * The card's heading. Whoever asked is named; what the work's own author asked for isn't somebody else's word on it, so
 * that says only "The request", and the card says who wrote it.
 */
export function askedHeading(
  requests: readonly { readonly by: { readonly login: string } }[],
  author: string,
  me: string | undefined,
  name: (login: string) => string,
): string {
  const by = new Set(requests.map((r) => r.by.login));
  const [only] = by;
  if (by.size === 1 && only !== undefined) {
    if (only === me) return "You asked for";
    if (only !== author) return `${name(only)} asked for`;
  }
  return requests.length === 1 ? "The request" : "The requests";
}
