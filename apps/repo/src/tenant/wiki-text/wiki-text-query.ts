// A search across wikis, as the fact stores and the Tenants take it: the same words in both, so their
// pages come in one order. Pure.
import { MAX_TERMS } from "@githost/directory/rank";
import { tokenize } from "@githost/directory/tokens";
import { HttpError } from "@githost/lib/http-error";
import { matchOf } from "../../wiki/wiki-query.ts";
import type * as WikiText from "./wiki-text.ts";

/** The longest login an owner narrowing takes. */
const MAX_OWNER = 100;

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** The narrowing `params` hold (`in`, `owner`); 400 contract for a value that isn't one. */
function narrowOf(params: URLSearchParams): WikiText.Narrow {
  const where = params.get("in");
  const owner = params.get("owner");
  if (!(where === null || where === "title" || where === "text"))
    return contract("in must be title or text");
  if (owner !== null && (owner === "" || owner.length > MAX_OWNER))
    return contract("owner must be a login");
  return {
    ...(where === null ? {} : { in: where }),
    ...(owner === null ? {} : { owner }),
  };
}

/** A narrowing as query parameters, null leaving one out. */
const narrowParams = (
  n: WikiText.Narrow,
): Readonly<Record<"in" | "owner", string | null>> => ({
  in: n.in ?? null,
  owner: n.owner ?? null,
});

/** A narrowing as one string of query parameters. */
function narrowText(n: WikiText.Narrow): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(narrowParams(n)))
    if (v !== null) out.set(k, v);
  return out.toString();
}

/** `q` as an FTS5 expression, and the words it looks for; 422 with none to look for. */
function wordsOf(
  q: string,
  where: WikiText.Narrow["in"],
): { readonly match: string; readonly terms: readonly string[] } {
  const asked = matchOf(q);
  const terms = asked.ok
    ? [...new Set(asked.words.flatMap((w) => tokenize(w)))]
    : [];
  if (!asked.ok || terms.length === 0)
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: asked.ok ? "q: say a word to look for" : asked.message,
    });
  return {
    match:
      // Never its repository's word, which is in the index too.
      "{" + (where ?? "title text") + "} : (" + asked.match + ")",
    terms: terms.slice(0, MAX_TERMS),
  };
}

export { narrowOf, narrowParams, narrowText, wordsOf };
