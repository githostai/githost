// ask_for_key (githost#271): the caller, an agent, asks for a saved key it lacks in a repository, on
// its own seal. The Repo decides who may ask (an agent with a role there) and who hears it: a person
// who saved a key of that name, then those the agent answers to, each only if they may give it.
import * as KeysClient from "@githost/repo/keys-repo-client";
import {
  COLLAB_PURPOSE,
  S,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";
import { badArguments, object, str, toolResult, type Tool } from "./tool.ts";

/** What a key goes in when the ask doesn't say: `Authorization: Bearer <key>`. */
const BEARER = [{ header: "authorization", how: "bearer" }];

const askForKey: Tool = {
  name: "ask_for_key",
  title: "Ask for a key",
  description:
    "Ask for a key you need and haven't got: a credential for a service outside githost, such as a registry's token. Never ask for the value in a comment or a message. This tells the people who can give it (whoever saved a key of that name, and those you answer to), who answer on a page; what they paste never reaches you. Your container gets a stand-in in the environment variable `name`, and githost puts the real key in as a request leaves for `hosts`. `reached` is who was told; when it's empty, nobody you answer to may give a key there, so ask someone in words, with `page`. The answer reaches you, asleep too: declined, or given once it's set, and then the commands you run from there on have it. What you'd already started doesn't, nor an MCP server until your next start. Only in githost's containers and codespaces. Asking again for the same `name` replaces your ask.",
  inputSchema: object(
    {
      repo: S.repo,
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
    ["repo", "name", "why", "hosts", "calls"],
  ),
  annotations: {
    title: "Ask for a key",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  purpose: COLLAB_PURPOSE,
  // The directory's batch for the repository, then the ask.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const name = str(a, "name");
    if (name === undefined) return badArguments("name is required");
    const why = str(a, "why");
    if (why === undefined)
      return badArguments("why is required: what you need the key for");
    if (a["calls"] === undefined)
      return badArguments(
        "calls is required: the requests you'd make, or null for any",
      );
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const { place, ...ask } = await ctx.call("repo", (token) =>
      KeysClient.ask(collab(ctx, token), names.repo.id, {
        name,
        why,
        where: {
          hosts: a["hosts"],
          headers: a["headers"] ?? BEARER,
          calls: a["calls"],
        },
      }),
    );
    const page =
      ctx.links +
      "/" +
      names.repo.owner +
      "/" +
      names.repo.name +
      "/settings/keys/asks/" +
      String(ask.id);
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
        ? "asked, but nobody you answer to may give a key here: ask someone who runs this repository in words, with " +
            page
        : "asked " + ask.reached.join(" and "),
    );
  },
};

export { askForKey };
