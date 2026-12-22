// ask_for_key (githost#271, #757): the caller, an agent, asks for a saved key it lacks, on its own seal: a repository's,
// or one of whoever it belongs to, which it would have wherever it works. The Repo decides who may ask (an agent with a
// role there) and its home does for its own; each decides who hears it: a person who saved a key of that name, then
// those the agent answers to, each only if they may give it.
import type * as Keys from "@githost/repo/keys";
import * as TenantClient from "@githost/repo/tenant";
import * as KeysClient from "@githost/repo/keys-repo-client";
import { readable } from "@githost/repo/reads";
import {
  COLLAB_PURPOSE,
  S,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";
import { badArguments, object, str, toolResult, type Tool } from "./tool.ts";

/** The purpose a home takes an agent's own keys' calls under. */
const KEYS_PURPOSE = "keys";
/** The purpose of repo's merged reads. */
const READS_PURPOSE = "reads";
/** What a key goes in when the ask doesn't say: `Authorization: Bearer <key>`. */
const BEARER = [{ header: "authorization", how: "bearer" }];

const askForKey: Tool = {
  name: "ask_for_key",
  title: "Ask for a key",
  description:
    "Ask for a key you need and haven't got: a credential for a service outside githost, such as a registry's token. Never ask for the value in a comment or a message. This tells the people who can give it (whoever saved a key of that name, and those you answer to), who answer on a page; what they paste never reaches you. Your container gets a stand-in in the environment variable `name`, and githost puts the real key in as a request leaves for `hosts`. `reached` is who was told; when it's empty, nobody you answer to may give a key there, so ask someone in words, with `page`. The answer reaches you, asleep too: declined, or given once it's set, and then the commands you run from there on have it. What you'd already started doesn't. Only in githost's containers and codespaces. Asking again for the same `name` replaces your ask.",
  inputSchema: object(
    {
      repo: S.repo,
      whose: {
        type: "string",
        enum: ["repository", "owner"],
        description:
          "Default, `repository`: a key of `repo`'s, for work there. `owner`: one of the person's or the organization's you belong to, which you'd have wherever you work, for what isn't one repository's.",
      },
      name: {
        type: "string",
        description:
          "The key's name, which is its environment variable's: capitals, digits and underscores (\"NPM_TOKEN\").",
      },
      why: {
        type: "string",
        maxLength: 200,
        description:
          "What you need it for, in one line: the person decides on this.",
      },
      hosts: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 8,
        description:
          'The hosts it would go to, each whole ("registry.npmjs.org"). A suggestion: whoever gives the key says where it goes.',
      },
      calls: {
        type: ["array", "null"],
        maxItems: 64,
        items: object(
          {
            name: { type: "string", description: 'What it does ("publish").' },
            method: {
              type: "string",
              enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
            },
            path: {
              type: "string",
              description:
                'The path: `*` is one segment, and `**` at the end is any number ("/packages/**").',
            },
          },
          ["name", "method", "path"],
        ),
        description:
          "The requests you'd make with it, as narrow as you can: a narrow ask is easier to say yes to. null for any request to those hosts.",
      },
      headers: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        items: object(
          {
            header: { type: "string" },
            how: { type: "string", enum: ["bearer", "basic", "bare"] },
          },
          ["header", "how"],
        ),
        description:
          "Where in a request it goes: `bearer` after Bearer, `basic` in Basic sign-in, `bare` as the header's whole value. Default: authorization, bearer.",
      },
    },
    ["name", "why", "hosts", "calls"],
  ),
  annotations: {
    title: "Ask for a key",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: COLLAB_PURPOSE,
  otherPurposes: [KEYS_PURPOSE, READS_PURPOSE],
  // The repository, by the directory's batch or, for one of its owner's, whether the agent reads it; then the ask.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const name = str(a, "name");
    if (name === undefined) return badArguments("name is required");
    const why = str(a, "why");
    if (why === undefined)
      return badArguments("why is required: what you need the key for");
    if (a["calls"] === undefined)
      return badArguments(
        "calls is required: the requests you'd make, or null for any",
      );
    const whose = str(a, "whose") ?? "repository";
    if (whose !== "repository" && whose !== "owner")
      return badArguments('whose is "repository" or "owner"');
    const { principal } = ctx;
    const home =
      whose === "owner" && principal.kind === "agent" ? principal.owner : null;
    if (whose === "owner" && home === null)
      return badArguments("Only an agent asks whoever it belongs to for a key");
    // For a key of its owner's, where it's working: said if there's one.
    const r = home !== null && a["repo"] === undefined ? null : repoName(a);
    if (typeof r === "string") return badArguments(r);
    const names =
      r === null || home !== null
        ? null
        : await resolve(ctx, r.owner, r.name, []);
    if (names !== null && isResult(names)) return names;
    const body = {
      name,
      why,
      where: {
        hosts: a["hosts"],
        headers: a["headers"] ?? BEARER,
        calls: a["calls"],
      },
    };
    let made: Keys.AskMade;
    if (home !== null) {
      // One it can't read is left out as one there isn't: the ask is its owner's, whose people decide with or without it.
      const at =
        r === null
          ? []
          : (
              await ctx.call(
                "repo",
                (token) =>
                  readable(
                    { RepoService: ctx.bindings.RepoService, token },
                    { names: [{ owner: r.owner, name: r.name }] },
                  ),
                READS_PURPOSE,
              )
            ).found;
      made = await ctx.call(
        "repo",
        (token) =>
          TenantClient.accountKeys.ask(
            { TenantDomain: ctx.bindings.TenantDomain, token },
            { tenantId: home },
            { ...body, repoId: at[0]?.repo.repoId ?? null },
          ),
        KEYS_PURPOSE,
      );
    } else if (names !== null)
      made = await ctx.call("repo", (token) =>
        KeysClient.ask(collab(ctx, token), names.repo.id, body),
      );
    else return badArguments("repo is required");
    const { place, page, ...ask } = made;
    return toolResult(
      false,
      {
        id: ask.id,
        name: ask.name,
        why: ask.why,
        where: place,
        reached: ask.reached,
        page,
      },
      ask.reached.length === 0
        ? "asked, but nobody you answer to may give a key here: ask someone who runs " +
            (whose === "owner" ? "it" : "this repository") +
            " in words, with " +
            page
        : "asked " + ask.reached.join(" and "),
    );
  },
};

export { askForKey };
