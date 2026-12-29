// Every test file's databases get their schemas first: a Tenant that ingests a repository queues a facts/write
// (src/tenant/facts), which must land somewhere, and an Inbox asks the directory whom its owner blocks before it takes
// a line in (src/inbox/blocked).
import { env } from "cloudflare:workers";
import { beforeAll } from "vitest";
import { applyDirectory, applyFacts } from "./directory.ts";

beforeAll(async () => {
  await Promise.all([applyFacts(env.facts), applyDirectory(env.directory)]);
});
