import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addressProblems,
  takenHosts,
  type DnsRecord,
  type Holder,
} from "./dns.ts";

const zone: DnsRecord[] = [
  { name: "git.example.com", type: "CNAME", content: "pages.example.net" },
  { name: "git.example.com", type: "TXT", content: "verification" },
  { name: "api.git.example.com", type: "MX", content: "mail.example.com" },
];
const records = (name: string) =>
  Promise.resolve(zone.filter((r) => r.name === name));

void test("a record that answers requests is taken; mail and text records aren't", async () => {
  assert.deepEqual(
    await takenHosts(["git.example.com", "api.git.example.com"], records),
    ["git.example.com CNAME pages.example.net"],
  );
  assert.deepEqual(await takenHosts(["code.example.com"], records), []);
});

const HOSTS = [
  "git.example.com",
  "www.git.example.com",
  "api.git.example.com",
] as const;
const ours = (prefix: string) => ({
  web: `${prefix}-web`,
  all: [`${prefix}-web`, `${prefix}-api`],
});
const live: Holder[] = [
  { name: "gh-web", hostnames: ["git.example.com", "www.git.example.com"] },
  { name: "gh-api", hostnames: ["api.git.example.com"] },
  { name: "gh-repo", hostnames: [] },
];
const none = () => Promise.resolve([]);
/** A custom domain's own record, as Cloudflare makes it for each hostname a Worker holds. */
const held = (name: string) =>
  Promise.resolve<DnsRecord[]>([{ name, type: "AAAA", content: "100::" }]);

void test("an instance takes free hostnames, and keeps its own", async () => {
  assert.deepEqual(await addressProblems(HOSTS, ours("gh"), [], none), []);
  assert.deepEqual(await addressProblems(HOSTS, ours("gh"), live, held), []);
});

void test("another instance's hostnames are refused, each with the Worker that holds it", async () => {
  assert.deepEqual(await addressProblems(HOSTS, ours("new"), live, held), [
    "git.example.com is the Worker gh-web's",
    "www.git.example.com is the Worker gh-web's",
    "api.git.example.com is the Worker gh-api's",
  ]);
});

void test("a hostname no Worker holds is still refused when a DNS record answers at it", async () => {
  assert.deepEqual(await addressProblems(HOSTS, ours("gh"), [], records), [
    "git.example.com CNAME pages.example.net is a DNS record a deploy would replace",
  ]);
});

void test("an instance that's up stays at its address", async () => {
  assert.deepEqual(
    await addressProblems(["typo.example.com"], ours("gh"), live, none),
    [
      "gh-web is at git.example.com and www.git.example.com, and a deploy would take it off there",
    ],
  );
});
