// A person's connection reads a repository's files through one tool, `record`, with the agents' read
// tools behind it: each kind of read is one of them, on the caller's seal.
import {
  CODE_PURPOSE,
  compare,
  listTree,
  log,
  readFile,
} from "./code-tools.ts";
import { S } from "./collab-kit.ts";
import { READ, badArguments, object, type Tool } from "./tool.ts";

/** The connector's `record`: each kind of read is the agents' read tool of it (a Map: own keys only). */
const READS: ReadonlyMap<string, Tool> = new Map([
  ["file", readFile],
  ["tree", listTree],
  ["history", log],
  ["diff", compare],
]);

/**
 * A person's connection reads a repository through one tool, as on main: the same calls on the same
 * seal as the agents' tools make, so it reaches what the person reads and no more.
 */
const recordReads: Tool = {
  name: "record",
  title: "Read the record",
  description:
    "Reads a repository: `file` (a file's text at a ref), `tree` (a directory), `history` (commits, or one path's), or `diff` (base...head), with paging. Each answer has a link to its page.",
  inputSchema: object(
    {
      repo: S.repo,
      read: {
        type: "string",
        enum: [...READS.keys()],
        description:
          "file: path, ref, offset. tree: path, ref, recursive. history: ref, path, after or cursor. diff: base and head, page, files_page, or one file's path.",
      },
      path: { type: "string", description: "A path from the root." },
      ref: {
        type: "string",
        description: "A branch, tag or commit. Default: the default branch.",
      },
      base: { type: "string", description: "diff: what to compare against." },
      head: { type: "string", description: "diff: what changed." },
      recursive: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 1000 },
      after: { type: "string" },
      cursor: { type: "string" },
      page: { type: "integer", minimum: 1, maximum: 1000 },
      per_page: { type: "integer", minimum: 1, maximum: 100 },
      offset: {
        type: "integer",
        minimum: 0,
        description: "file: the character to start from (`next_offset`).",
      },
      files_page: { type: "integer", minimum: 1, maximum: 100 },
      files_per_page: { type: "integer", minimum: 1, maximum: 100 },
    },
    ["repo", "read"],
  ),
  annotations: { title: "Read the record", ...READ },
  purpose: CODE_PURPOSE,
  bound: 1,
  write: false,
  async handler(a, ctx) {
    const { read, ...args } = a;
    const tool = typeof read === "string" ? READS.get(read) : undefined;
    return tool === undefined
      ? badArguments("read must be one of: " + [...READS.keys()].join(", "))
      : tool.handler(args, ctx);
  },
};

export { recordReads };
