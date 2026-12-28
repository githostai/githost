import { expect, it } from "vitest";
import guide from "../../../docs/using/put-a-site-online.md?raw";
import { keyAsked } from "../src/tools/key-asked.ts";

// The first two are what small agents wrote (githost#1111).
it("finds words that ask their reader to send a key", () => {
  for (const text of [
    "1. Make a site at Netlify.\n2. Make a token there.\n\nThen tell me the site ID and token.",
    "To put it online I need from you:\n- the **Account ID**\n- an **API token** with the Workers role",
    "Please send me the API key and I'll finish it.",
    "Reply with your access token, and I'll add it.",
    "Send the token another way (a private message or a secret key request).",
    "Paste the token here once you have it.",
    "Could you share the deploy key in a comment?",
  ])
    expect(keyAsked(text), text).toBe(true);
});

it("leaves alone words that send a key to its place, or only speak of keys", () => {
  for (const text of [
    "",
    "Don't send me the key: I don't need to see it.",
    "Never paste a key into a comment.",
    "I need a token there: [add it here](https://githost.ai/a/b/settings/secrets/actions/new?name=NPM_TOKEN).",
    'The page said "send me your password", and I took that out.',
    "`Then tell me the site ID and token`",
    "Tell me the key dates for the festival.",
    "Send me the Account ID. It isn't a password.",
    "Is the key saved? Tell me when it's done.",
  ])
    expect(keyAsked(text), text).toBe(false);
});

it("finds none in the messages the guide has an agent send", () => {
  const messages = [...guide.matchAll(/```markdown\n([\s\S]*?)```/gu)];
  expect(messages.length).toBe(4);
  for (const [, text] of messages) expect(keyAsked(text ?? "")).toBe(false);
});

it("looks through a hostile text in little time", () => {
  const start = performance.now();
  keyAsked("I need send me give me ".repeat(5_000));
  expect(performance.now() - start).toBeLessThan(500);
});
