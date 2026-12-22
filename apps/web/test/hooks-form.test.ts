// The form that adds or changes a webhook (githost#722): GitHub's three choices of events, a secret that's
// kept unless it's replaced or taken away, and a refusal said beside the field it's about.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HOOK_EVENTS,
  hookRefusal,
  readHookForm,
  typedOf,
} from "../src/lib/hooks-form.ts";
import type * as Webhooks from "@githost/repo/webhooks";

const form = (fields: Record<string, string | readonly string[]>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields))
    for (const one of typeof v === "string" ? [v] : v) f.append(k, one);
  return f;
};

void test("a new hook: pushes by default, everything as *, or what was picked", () => {
  const base = {
    url: "https://ci.example.com/in",
    content_type: "json",
    ssl: "on",
    active: "1",
  };
  const push = readHookForm(
    form({ ...base, which: "push", secret: "s3" }),
    false,
  );
  assert.ok("write" in push);
  assert.deepEqual(push.write, {
    url: "https://ci.example.com/in",
    contentType: "json",
    events: ["push"],
    insecureSsl: false,
    active: true,
    secret: "s3",
  });
  const all = readHookForm(
    form({ ...base, which: "everything", events: ["issues"] }),
    false,
  );
  assert.ok("write" in all);
  assert.deepEqual(all.write.events, ["*"]);
  // A new hook with no secret sends none, rather than one that's empty.
  assert.equal("secret" in all.write, false);
  const picked = readHookForm(
    form({
      ...base,
      which: "pick",
      events: ["issues", "made_up", "pull_request"],
    }),
    false,
  );
  assert.ok("write" in picked);
  assert.deepEqual(picked.write.events, ["issues", "pull_request"]);
});

void test("a hook off, form-encoded and without SSL verification says so", () => {
  const r = readHookForm(
    form({
      url: "http://ci.example.com/in",
      content_type: "form",
      which: "push",
      ssl: "off",
    }),
    false,
  );
  assert.ok("write" in r);
  assert.equal(r.write.active, false);
  assert.equal(r.write.contentType, "form");
  assert.equal(r.write.insecureSsl, true);
});

void test("what's wrong is said beside its field, and what was typed comes back", () => {
  const none = readHookForm(form({ url: "", which: "pick" }), false);
  assert.ok("problems" in none);
  assert.match(none.problems.url ?? "", /where to send/);
  assert.match(none.problems.events ?? "", /at least one/);
  const bad = readHookForm(
    form({ url: "ftp://x.example", which: "push" }),
    false,
  );
  assert.ok("problems" in bad);
  assert.match(bad.problems.url ?? "", /https:\/\//);
  assert.equal(bad.typed.url, "ftp://x.example");
});

void test("a change keeps the secret when it's left empty, replaces it when typed, and takes it away when asked", () => {
  const base = { url: "https://ci.example.com/in", which: "push", active: "1" };
  const kept = readHookForm(form({ ...base, secret: "" }), true);
  assert.ok("write" in kept);
  assert.equal("secret" in kept.write, false);
  const replaced = readHookForm(form({ ...base, secret: "new" }), true);
  assert.ok("write" in replaced);
  assert.equal(replaced.write.secret, "new");
  const dropped = readHookForm(
    form({ ...base, secret: "ignored", drop_secret: "1" }),
    true,
  );
  assert.ok("write" in dropped);
  assert.equal(dropped.write.secret, null);
  // Adding, there's nothing to take away.
  const adding = readHookForm(form({ ...base, drop_secret: "1" }), false);
  assert.ok("write" in adding);
  assert.equal("secret" in adding.write, false);
});

void test("a hook's settings fill the form as GitHub's three choices", () => {
  const hook = (events: readonly string[]): Webhooks.Val => ({
    webhookId: 2,
    version: "1",
    name: "web",
    active: true,
    events,
    config: {
      url: "https://ci.example.com/in",
      contentType: "json",
      insecureSsl: false,
      hasSecret: true,
    },
    lastResponse: { code: null, status: "unused", message: null },
    lastFailedAt: null,
    createdAt: 0,
    updatedAt: 0,
  });
  assert.equal(typedOf(hook(["*"])).which, "everything");
  assert.equal(typedOf(hook(["push"])).which, "push");
  assert.deepEqual(typedOf(hook(["push", "issues"])), {
    url: "https://ci.example.com/in",
    contentType: "json",
    which: "pick",
    picked: ["push", "issues"],
    insecureSsl: false,
    active: true,
    dropSecret: false,
  });
});

void test("the Repo's refusal goes beside the field it names, as a sentence", () => {
  assert.deepEqual(hookRefusal("the url must be a public http(s) address"), {
    url: "The url must be a public http(s) address.",
  });
  assert.deepEqual(hookRefusal("at most 20 webhooks"), {
    form: "At most 20 webhooks.",
  });
  assert.deepEqual(hookRefusal("secret too long"), {
    secret: "Secret too long.",
  });
});

void test("the events offered are GitHub's, push and issues among them", () => {
  assert.ok(HOOK_EVENTS.includes("push"));
  assert.ok(HOOK_EVENTS.includes("issues"));
  assert.ok(!HOOK_EVENTS.includes("*"));
});
