// The form that adds or changes a repository's webhook (githost#722), read into what the Repo takes
// (Webhooks.Write) and what to show again when it's refused. The Repo checks the rest (a public address,
// the counts) and its refusal is said beside the field it's about.
import type * as Webhooks from "@githost/repo/webhooks";
import { WEBHOOK_EVENTS } from "@githost/github-shapes/webhooks";

/** The events a hook can be sent, as GitHub names them, in GitHub's order. */
export const HOOK_EVENTS: readonly string[] = Object.keys(WEBHOOK_EVENTS);

/** Which events, as the form asks: GitHub's three choices. */
export type Which = "push" | "everything" | "pick";

/** What the form holds: what was typed, never the secret. */
export interface HookTyped {
  readonly url: string;
  readonly contentType: "json" | "form";
  readonly which: Which;
  readonly picked: readonly string[];
  readonly insecureSsl: boolean;
  readonly active: boolean;
  /** On a change: take the secret away. */
  readonly dropSecret: boolean;
}

export type HookProblems = {
  url?: string;
  events?: string;
  secret?: string;
  form?: string;
};

export const NEW_HOOK: HookTyped = {
  url: "",
  contentType: "json",
  which: "push",
  picked: [],
  insecureSsl: false,
  active: true,
  dropSecret: false,
};

/** A hook's settings as the form shows them. */
export function typedOf(hook: Webhooks.Val): HookTyped {
  const events = hook.events;
  const which: Which = events.includes("*")
    ? "everything"
    : events.length === 1 && events[0] === "push"
      ? "push"
      : "pick";
  return {
    url: hook.config.url,
    contentType: hook.config.contentType,
    which,
    picked: which === "pick" ? events : [],
    insecureSsl: hook.config.insecureSsl,
    active: hook.active,
    dropSecret: false,
  };
}

const text = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};

/**
 * The posted form: what to send the Repo, or the problems with it. `changing`: an empty secret keeps the
 * hook's, rather than meaning none.
 */
export function readHookForm(
  form: FormData,
  changing: boolean,
): { readonly typed: HookTyped } & (
  | { readonly write: Webhooks.Write }
  | { readonly problems: HookProblems }
) {
  const whichRaw = text(form, "which");
  const which: Which =
    whichRaw === "everything" || whichRaw === "pick" ? whichRaw : "push";
  const picked = form
    .getAll("events")
    .filter(
      (e): e is string => typeof e === "string" && HOOK_EVENTS.includes(e),
    );
  const typed: HookTyped = {
    url: text(form, "url").trim(),
    contentType: text(form, "content_type") === "form" ? "form" : "json",
    which,
    picked,
    insecureSsl: text(form, "ssl") === "off",
    active: text(form, "active") === "1",
    dropSecret: changing && text(form, "drop_secret") === "1",
  };
  const problems: HookProblems = {};
  if (typed.url === "") problems.url = "Say where to send them.";
  else if (!/^https?:\/\/[^\s]+$/i.test(typed.url) || !URL.canParse(typed.url))
    problems.url =
      "That isn't a web address: it starts with https:// or http://.";
  if (which === "pick" && picked.length === 0)
    problems.events = "Pick at least one event, or choose another option.";
  if (Object.keys(problems).length > 0) return { typed, problems };
  const secret = text(form, "secret");
  const events =
    which === "everything" ? ["*"] : which === "push" ? ["push"] : picked;
  return {
    typed,
    write: {
      url: typed.url,
      contentType: typed.contentType,
      events,
      insecureSsl: typed.insecureSsl,
      active: typed.active,
      // Left empty: a new hook has none, and a changed one keeps its own. Taken away only when asked.
      ...(typed.dropSecret
        ? { secret: null }
        : secret !== ""
          ? { secret }
          : {}),
    },
  };
}

/** The Repo's refusal, beside the field it's about: its message names what it refused. */
export function hookRefusal(message: string): HookProblems {
  const m = message.toLowerCase();
  if (/url|address|host/.test(m)) return { url: sentence(message) };
  if (/secret/.test(m)) return { secret: sentence(message) };
  if (/event/.test(m)) return { events: sentence(message) };
  return { form: sentence(message) };
}

const sentence = (s: string): string => {
  const t = s.trim();
  if (t === "") return "githost refused it.";
  const first = t[0]?.toUpperCase() ?? "";
  return `${first}${t.slice(1)}${/[.!?]$/.test(t) ? "" : "."}`;
};
