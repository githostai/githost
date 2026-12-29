// The variables' form and what it does, at a repository's level (settings/actions.astro) and an
// environment's (settings/environments/[...path].astro): each page lays it out with VariableForm and
// VariablesList. Calls: `variablePosted` 1, `variableAsked` 1.
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { deleteVariable, saveVariable, variable } from "./settings";

/** Whose variables: `environment`'s, or the repository's own (undefined). */
export interface VariablesOf {
  readonly repoId: number;
  readonly environment: string | undefined;
}

/** The open form: the variable it changes (none: a new one), as it is or as typed. */
export interface VariableFormView {
  readonly was: string | undefined;
  readonly name: string;
  readonly value: string;
  /** Why it wasn't saved, and the status that goes with it. */
  readonly refused?: { readonly why: string; readonly status: number };
}

/** What a POST came to: words for the page it goes back to, or the form again. */
export type VariablePosted =
  | { readonly kind: "done" | "failed"; readonly words: string }
  | { readonly kind: "form"; readonly form: VariableFormView };

/** A POST of the form (`save`) or of a delete's confirmation (`delete`). */
export async function variablePosted(
  s: Services,
  of: VariablesOf,
  posted: FormData,
): Promise<VariablePosted> {
  const text = (k: string): string => {
    const v = posted.get(k);
    return typeof v === "string" ? v : "";
  };
  const asked = text("was");
  const was = asked === "" ? undefined : asked;
  const typed = text("name").trim();
  const name = (typed === "" ? asked : typed).toUpperCase();
  // A form sends a textarea's line breaks as CRLF; a script is meant with LF.
  const value = text("value").replace(/\r\n/g, "\n");
  const deletes = text("action") === "delete";
  try {
    if (deletes) {
      await deleteVariable(s, of.repoId, of.environment, name);
      return { kind: "done", words: `${name} is deleted.` };
    }
    await saveVariable(s, of.repoId, of.environment, was, name, value);
    return {
      kind: "done",
      words:
        of.environment === undefined
          ? `${name} is saved. Runs that start from now on use it.`
          : `${name} is saved. Jobs that deploy to ${of.environment} from now on use it.`,
    };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    const why = `${e.message.charAt(0).toUpperCase()}${e.message.slice(1)}.`;
    return deletes
      ? { kind: "failed", words: why }
      : {
          kind: "form",
          form: { was, name, value, refused: { why, status: e.status } },
        };
  }
}

/** The form the address asks for (`?set=variable`, and `&name=` for one that's there); undefined for none. */
export async function variableAsked(
  s: Services,
  of: VariablesOf,
  q: URLSearchParams,
): Promise<VariableFormView | undefined> {
  if (q.get("set") !== "variable") return undefined;
  const name = q.get("name");
  if (name === null) return { was: undefined, name: "", value: "" };
  const v = await variable(s, of.repoId, of.environment, name);
  return { was: v.name, name: v.name, value: v.value };
}
