// The page where somebody answers an agent's ask for a key, for a repository's keys and for a person's or an
// organization's alike: what the ask is, the POST that gives the key or says no, and, once it's over, how it was
// answered and whether the agent has the key now. The route files say whose keys these are (AskAt).
//
// Calls: the ask and its names (AskAt.read), while the ask waits, the agent (1), who can direct it (2) and what it's working on (2), and one more for an
// answer or a no.
import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import type * as KeyPlace from "@githost/lib/key-place";
import { agentId, whoDirects } from "./account/who-steers";
import { workingOn, type WorkingOn } from "./account/working-on";
import { formText } from "./form";
import { directedToo, type AskedKey } from "./keys-asked";
import {
  PASTE_AGAIN,
  readKey,
  readTyped,
  readUntil,
  readWhere,
  typedOf,
  type KeyProblems,
  type KeyTyped,
} from "./keys-form";

/** Most a no says of why, in characters: repo's MAX_BECAUSE. */
export const MAX_BECAUSE = 200;

export interface AskAnswerBody {
  readonly value: string | null;
  readonly where: KeyPlace.Place | null;
  readonly until: number | null;
  readonly mayPassOn: boolean;
  readonly sure?: boolean;
}

/** Whose asks these are, and what's done with one. */
export interface AskAt {
  /** The Keys list's page. */
  readonly list: string;
  readonly read: (id: number) => Promise<AskedKey | undefined>;
  readonly answer: (id: number, body: AskAnswerBody) => Promise<unknown>;
  readonly decline: (id: number, because: string | null) => Promise<void>;
  /** A refusal, beside the field it's about. */
  readonly refusal: (
    e: HttpError,
    at: { readonly key: string; readonly agent: string },
  ) => KeyProblems;
}

export interface AskView extends AskedKey {
  /** This ask's own page. */
  readonly here: string;
  readonly list: string;
  /** The agent, as sentences name it. */
  readonly agent: string;
  readonly typed: KeyTyped;
  readonly until: string;
  /** Whether the agent may let agents below it use the key. */
  readonly passOn: boolean;
  readonly problems: KeyProblems;
  /** githost knows the service, and the agent asked for an address that isn't its own. */
  readonly elsewhere: boolean;
  /** The pasted key looks like another service's: repo's words. Asked once, and then its person may insist. */
  readonly looksElsewhere: string | undefined;
  /** Who else can have the agent use the key, in a sentence; undefined when nobody else can, or it isn't asked now. */
  readonly directed: string | undefined;
  /** What the agent is working on, as far as the viewer may read it; null for nothing to say. */
  readonly working: WorkingOn | null;
  /** Asking for the reason before saying no. */
  readonly declining: boolean;
}

/** `id` as the path has it. */
export async function askPage(
  Astro: AstroGlobal,
  at: AskAt,
  id: number,
): Promise<AskView | Response> {
  const asked = Number.isSafeInteger(id) ? await at.read(id) : undefined;
  if (asked === undefined)
    return Astro.redirect(`${at.list}?did=ask-gone`, 303);
  const { ask, key: saved } = asked;
  const here = `${at.list}/asks/${String(ask.id)}`;
  const agent = ask.agent ?? "This agent";
  // The known service's own hosts, where the agent asked for others; and where githost doesn't know the name, none:
  // its person says where the key goes.
  const elsewhere = ask.usual !== null && !ask.usualHosts;
  const hosts =
    ask.usual === null ? [] : elsewhere ? ask.usual.hosts : ask.place.hosts;
  const view: AskView = {
    ...asked,
    here,
    list: at.list,
    agent,
    // An ask for any request starts with neither choice made: its person picks.
    typed: {
      ...typedOf(ask.place),
      any: ask.place.calls === null ? null : false,
      name: ask.name,
      hosts: hosts.join("\n"),
    },
    until: "",
    // As it was, for one that had the key before: answering again isn't taking back a no.
    passOn: saved?.has?.mayPassOn ?? true,
    problems: {},
    elsewhere,
    looksElsewhere: undefined,
    directed: undefined,
    working: null,
    declining: !ask.gone && Astro.url.searchParams.get("no") === "1",
  };
  // Over already, whoever pressed: the page says how, and nothing is sent twice.
  const about = async (): Promise<Pick<AskView, "directed" | "working">> => {
    if (asked.over !== null || ask.gone || ask.agent === undefined)
      return { directed: undefined, working: null };
    const { services } = Astro.locals;
    const id = await agentId(services, ask.agent);
    if (id === undefined)
      return { directed: directedToo(agent, null), working: null };
    const [by, working] = await Promise.all([
      whoDirects(services, id),
      workingOn(services, id),
    ]);
    return { directed: directedToo(agent, by), working };
  };
  if (Astro.request.method !== "POST")
    return view.declining ? view : { ...view, ...(await about()) };
  if (asked.over !== null) return Astro.redirect(here, 303);

  const form = await Astro.request.formData();
  if (formText(form, "action") === "decline") {
    const because = formText(form, "because").replace(/\s+/g, " ").trim();
    await at.decline(
      ask.id,
      because === "" ? null : because.slice(0, MAX_BECAUSE),
    );
    return Astro.redirect(here, 303);
  }
  // Retired since the form was opened: there's no agent to give it to, and the page says so.
  if (ask.gone) return Astro.redirect(here, 303);
  const until = formText(form, "until");
  const passOn = form.has("pass");
  const sure = formText(form, "sure") === "1";
  const day = readUntil(until, Date.now());
  const typed =
    saved === null ? { ...readTyped(form), name: ask.name } : view.typed;
  let problems: KeyProblems = "problem" in day ? { until: day.problem } : {};
  let looksElsewhere: string | undefined;
  let body: AskAnswerBody | undefined;
  if (saved !== null) {
    if ("until" in day)
      body = {
        value: null,
        where: null,
        until: day.until,
        mayPassOn: passOn,
      };
  } else {
    const key = readKey(form);
    const where = readWhere(typed);
    if ("problems" in where) problems = { ...problems, ...where.problems };
    if ("problem" in key) problems.key = key.problem;
    else if ("place" in where && "until" in day)
      body = {
        value: key.key,
        where: where.place,
        until: day.until,
        mayPassOn: passOn,
        ...(sure ? { sure } : {}),
      };
  }
  if (body !== undefined) {
    try {
      await at.answer(ask.id, body);
      return Astro.redirect(here, 303);
    } catch (e) {
      if (
        !(e instanceof HttpError) ||
        (e.status >= 500 && e.type !== "unavailable")
      )
        throw e;
      // Answered meanwhile, by the other person told of it.
      if (e.status === 404) return Astro.redirect(here, 303);
      if (e.type === "looks-elsewhere")
        looksElsewhere = e.message.replace(
          /\.?\s*Send it again with sure: true.*$/s,
          ".",
        );
      else
        problems = { ...problems, ...at.refusal(e, { key: ask.name, agent }) };
    }
  }
  if (saved === null) problems.key ??= PASTE_AGAIN;
  Astro.response.status = 422;
  return {
    ...view,
    typed,
    until,
    passOn,
    problems,
    looksElsewhere,
    ...(await about()),
    declining: false,
  };
}
