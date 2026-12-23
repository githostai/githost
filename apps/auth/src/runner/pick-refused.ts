// Why there's nowhere for an agent's start to go, in words: said by the start itself, and by the making of an
// agent that's to start there, before anything is made (POST /agents `start`).
import { HttpError } from "@githost/lib/http-error";
import * as SecretNames from "@githost/lib/secret-names";
import type * as Place from "../place/place.ts";
import * as Runner from "./runner.ts";

/** Where a person chose an agent runs, after "runs". */
function placeWords(place: Place.Place, computer: string | null): string {
  const on = "on " + (computer ?? "its owner's computers");
  if (place === "githost") return "on githost";
  if (place === "codespaces") return "in its person's codespaces";
  return place === "computer"
    ? on
    : `${on}, or on githost when that's off, full or can't start agents`;
}

/** Places by the names their person sees, each with its id where two share one. */
function placesSaid(
  places: readonly { readonly id: string; readonly name: string }[],
): string {
  const key = (name: string): string => name.trim().toLowerCase();
  const shared = new Map<string, number>();
  for (const { name } of places)
    shared.set(key(name), (shared.get(key(name)) ?? 0) + 1);
  return places
    .map(({ id, name }) =>
      (shared.get(key(name)) ?? 0) > 1 ? `${name} (${id})` : name,
    )
    .join(", ");
}

/**
 * Whom an agent asks to choose where `login` runs. A choice holds for the agents its agent starts, and one refused as it's made has no
 * page, so it's the page of the agent that starts it.
 */
const askFor = (login: string, by: string): string =>
  by === login || !by.includes("/")
    ? `Whoever ${login} answers to can choose that on ${login}'s page`
    : `Whoever ${by} answers to can choose that on ${by}'s page, and the agents ${by} starts run there too`;

/** A pick that found nowhere, for `login`, started by `by`, who named `runner`: the 422 it's refused with. */
function refused(
  pick: Runner.Refused,
  login: string,
  by: string,
  runner: string | null,
  /** The codespace of `by`'s where signing in to Claude would start it, when it waits for that (githost#870). */
  signInAt?: string,
): HttpError {
  const { type, message: why } = wordsOf(pick, login, by, runner);
  const message =
    signInAt === undefined
      ? why
      : `${login} needs you to sign in to Claude in ${signInAt} before it can start. Your own computer or an Anthropic API key will do too`;
  return new HttpError({ status: 422, type, message });
}

function wordsOf(
  pick: Runner.Refused,
  login: string,
  by: string,
  runner: string | null,
): { readonly type: string; readonly message: string } {
  switch (pick.why) {
    case "not-there":
      return {
        type: "not-there",
        message:
          pick.chosen && pick.place !== null
            ? `${login} runs ${placeWords(pick.place, pick.name)}: a person chose that, and an agent ` +
              "can't start it anywhere else. Leave the runner out, and it starts there"
            : `Nobody has chosen ${runner === Runner.CODESPACES_RUNNER ? "codespaces" : "githost"} for ${login}. ${askFor(login, by)}` +
              (pick.place === null
                ? ""
                : ". Or leave the runner out, and it starts on one of its owner's computers, if there is one"),
      };
    case "no-computer":
      return {
        type: "no-computer",
        message:
          (pick.chosen
            ? `${login} runs on a computer that isn't there now`
            : "The computer it ran on was removed") + ". Choose where it runs",
      };
    case "renews-outside":
      return {
        type: "not-there",
        message: `${login} runs in its person's codespaces now, and a renewed session stays where it is. Stop it, then start it, and it starts in one`,
      };
    case "no-codespace":
      return {
        type: "no-codespace",
        message:
          pick.name === null
            ? `There's no codespace where agents may work for ${login} to start in. Its person can make one, or let agents work in one they have`
            : `Agents may work in none of your codespaces now. Press Let agents work here on ${pick.name}'s page`,
      };
    case "shut":
      return {
        type: "codespace-shut",
        message:
          pick.shut === "access-ended"
            ? `Your access to the repository of ${pick.name} ended, so ${login} can't start in that codespace. Choose another place for it`
            : `${pick.name} has been shut since you were signed out everywhere, or since the token that made it was revoked. Put ${pick.name} back from Your codespaces, then start ${login}`,
      };
    case "not-allowed": {
      // Said so it can be passed on in a sentence: whose computer, who adds, and whom.
      const { name, owner } = pick;
      return {
        type: "not-allowed",
        message:
          `${name} is ${owner === null ? "a computer whose" : owner + "'s computer, whose"} list doesn't have ` +
          `${by} on it. Ask ${owner ?? "whoever registered it"} to add ${by} on ${name}'s page`,
      };
    }
    case "no-container":
      return { type: "no-container", message: noContainerWords(pick, login) };
    case "ambiguous":
      return {
        type: "ambiguous-runner",
        message: `More than one of this agent's owner's computers is named ${pick.name}: name one by its id (${pick.ids.join(", ")})`,
      };
    case "unknown":
      return {
        type: "no-runner",
        message:
          "There's no runner of this agent's owner by that id or name" +
          (pick.runners.length === 0
            ? `, and none ${by} may start agents on`
            : `. Those ${by} may start agents on: ` + placesSaid(pick.runners)),
      };
    case "none":
    case "full":
    case "offline":
      return {
        type: "no-runner",
        message:
          runner !== null
            ? "There's no runner of this agent's owner by that id or name"
            : by.includes("/")
              ? `There's nowhere to run ${login}: its owner has no computer, and nobody has chosen githost for it. ${askFor(login, by)}`
              : noWayWords(login, by),
      };
  }
}

/**
 * An agent with nothing to run on, to the person who starts it (githost#870): what it needs, then the ways its Start
 * page offers, the likeliest first. A plan is used only where its person signs in, so an organization's agent, which works in
 * nobody's own codespace, has the other two.
 */
function noWayWords(login: string, by: string): string {
  const owner = login.split("/")[0] ?? login;
  const needs = `${login} needs a way to use Claude before it can start`;
  return owner.toLowerCase() === by.toLowerCase()
    ? `${needs}. That can be a codespace where you sign in to Claude, your own computer, or an Anthropic API key. ` +
        `Start, on ${login}'s page, opens each`
    : `${needs}. That can be a computer of ${owner}'s, or an Anthropic API key that ${owner} keeps for its agents`;
}

function noContainerWords(
  pick: Extract<Runner.Refused, { readonly why: "no-container" }>,
  login: string,
): string {
  if (pick.because === "off")
    return "This githost doesn't run agents in its own containers. Start it on a computer instead";
  if (pick.because === "not-chosen")
    return SecretNames.notForAgent(pick.secret);
  if (pick.because === "not-here")
    return SecretNames.notForRepo(pick.secret, pick);
  if (pick.because === "elsewhere")
    return SecretNames.notForClaude(pick.secret);
  return (
    `${login} needs an Anthropic API key before it can run on githost: ` +
    (pick.ownerType === "Organization"
      ? "an owner of " + pick.owner
      : pick.owner) +
    ` can save one from Start, on ${login}'s page. It's kept as the Codespaces secret ANTHROPIC_API_KEY`
  );
}

export { refused };
