// githost's plugin's tools for an agent run on a person's own machine with no runner (requirements
// §7): its run begun and ended there, and its transcript appended by offset once the person has said
// that machine's transcripts go to githost. The plugin hides them from the model: they're the
// plugin's, not the agent's. Each is one call to the agent's own Account, through auth's routes.
import * as MachineClient from "@githost/auth/machine-client";
import type * as Machine from "@githost/auth/machine";
import * as SessionClient from "@githost/auth/session-client";
import { namedByIds } from "@githost/directory/read";
import { loginOf } from "./collab-kit.ts";
import { badArguments, object, toolResult, type Tool } from "./tool.ts";

/** One piece at most, in bytes: small beside the 4 MiB request cap, however JSON escapes it. */
const MAX_PIECE = 1 << 20;
/** A machine id or Claude Code session id: what the plugin makes, or anything as plain. */
const ID = /^[A-Za-z0-9-]{8,64}$/;
/** A githost session id. */
const SESSION_ID = /^[0-9a-f]{20}$/;

/** Which yes of a person's a piece is sent under, as auth marks them. */
const YES = /^[0-9a-f.]{1,64}$/;

/** A picture's name: the SHA-256 of its bytes, in lowercase hex. */
const PICTURE = /^[0-9a-f]{64}$/;
/** One picture at most, in bytes: as base64, with its call, it stays under MCP's MAX_BODY (4 MiB). */
const MAX_PICTURE = 2_900_000;
/** The id of the call that started a subagent, as Claude's API gives one. */
const CALL = /^[A-Za-z0-9_-]{1,128}$/;
/** What a subagent did at most, in bytes: escaped as JSON it's twice as much at worst, still under MAX_BODY. */
const MAX_SUBAGENT = 1_900_000;

const PURPOSE = "session";

const PLUGIN = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const beginSession: Tool = {
  name: "begin_session",
  title: "Begin your session on this machine",
  description:
    "For githost's plugin, on a person's own machine with no runner: your run for this Claude Code session, begun the first time and found again after (the same native_id is the same run). You work in one window at a time: beginning here moves you here from any other, and a conversation you moved from takes its own run back. `live` is the generation to name in take_delivery, so a window you've left hears it has moved. `transcripts` says whether its transcript may go up: `githost` once your person said so for this machine, else `unasked` or `machine`, and then it stays on the machine. With `githost`, `earlier` says whether what the conversation held before this may go too; otherwise it goes from here on. `pictures` says whether the pictures you look at from here on may go too (append_picture), and `subagents` whether what subagents you start from here on do may (append_subagent). `yes` says which yes it is: name it with each piece you send (append_transcript).",
  inputSchema: object(
    {
      native_id: { type: "string", description: "Claude Code's session id." },
      machine_id: {
        type: "string",
        description: "This machine's id, as the plugin keeps it.",
      },
      machine_name: {
        type: "string",
        description: "The machine's name, as its person knows it.",
      },
    },
    ["native_id", "machine_id", "machine_name"],
  ),
  annotations: { title: "Begin your session on this machine", ...PLUGIN },
  purpose: PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    const { native_id: nativeId, machine_id: id, machine_name: name } = a;
    if (typeof nativeId !== "string" || !ID.test(nativeId))
      return badArguments("native_id is Claude Code's session id");
    if (typeof id !== "string" || !ID.test(id))
      return badArguments("machine_id is 8 to 64 letters, digits or dashes");
    if (typeof name !== "string" || name.trim() === "")
      return badArguments("machine_name is the machine's name");
    const begun: Machine.Begun = await ctx.call("auth", (token) =>
      MachineClient.beginOnMachine(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        { nativeId, machine: { id, name } },
      ),
    );
    // Whose run it is, on which githost: the plugin keeps every agent's conversations on a machine in
    // one store, and sends only its own (plugins/githost/hooks/register.ts parseBegun).
    return toolResult(false, {
      session: begun.session,
      transcripts: begun.transcripts,
      earlier: begun.earlier,
      pictures: begun.pictures,
      subagents: begun.subagents,
      ...(begun.yes === undefined ? {} : { yes: begun.yes }),
      again: begun.again,
      live: begun.live,
      login: ctx.principal.login,
      agent_id: ctx.principal.id,
      origin: ctx.links,
    });
  },
};

const comeBack: Tool = {
  name: "come_back",
  title: "Come back to this window",
  description:
    "For githost's plugin, at a turn's end in a window you were moved from: your run here begins again, as `begin_session` begins it, only where nothing else holds you. That's when no session of yours is live, or the live one is another window of yours gone quiet (asleep on a machine): windows settle among themselves. Another window still heard, or a session on a runner, keeps you there: `back` false, with `held` saying where (`place` codespace or computer, its `state`, and `since`, milliseconds), and nothing changes. So does a session of yours here that somebody ended on githost, until your person types in this window: `ended_by` says who. `typed_ago` is how long ago they last did, in milliseconds, so what they typed after it was ended counts. With `back` true, the rest is begin_session's answer.",
  inputSchema: object(
    {
      native_id: { type: "string", description: "Claude Code's session id." },
      machine_id: {
        type: "string",
        description: "This machine's id, as the plugin keeps it.",
      },
      machine_name: {
        type: "string",
        description: "The machine's name, as its person knows it.",
      },
      typed_ago: {
        type: "integer",
        minimum: 0,
        description:
          "How long ago your person last typed in this window, in milliseconds. Left out: they haven't.",
      },
    },
    ["native_id", "machine_id", "machine_name"],
  ),
  annotations: { title: "Come back to this window", ...PLUGIN },
  purpose: PURPOSE,
  // auth, and with a session somebody ended, who that is.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const { native_id: nativeId, machine_id: id, machine_name: name } = a;
    if (typeof nativeId !== "string" || !ID.test(nativeId))
      return badArguments("native_id is Claude Code's session id");
    if (typeof id !== "string" || !ID.test(id))
      return badArguments("machine_id is 8 to 64 letters, digits or dashes");
    if (typeof name !== "string" || name.trim() === "")
      return badArguments("machine_name is the machine's name");
    const typedAgo = a.typed_ago ?? null;
    if (
      typedAgo !== null &&
      (typeof typedAgo !== "number" ||
        !Number.isSafeInteger(typedAgo) ||
        typedAgo < 0)
    )
      return badArguments("typed_ago is a whole number of milliseconds");
    const begun: Machine.Back = await ctx.call("auth", (token) =>
      MachineClient.backOnMachine(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        { nativeId, machine: { id, name }, typedAgo },
      ),
    );
    // Whose run it is, on which githost: the plugin keeps every agent's conversations on a machine in
    // one store, and sends only its own (plugins/githost/hooks/register.ts parseBegun).
    if (!begun.back)
      return toolResult(false, {
        back: false,
        held: begun.held,
        ...(begun.endedBy === null
          ? {}
          : {
              ended_by: loginOf(
                await namedByIds(ctx.directory, [begun.endedBy]),
                begun.endedBy,
              ),
            }),
      });
    return toolResult(false, {
      back: true,
      session: begun.session,
      transcripts: begun.transcripts,
      earlier: begun.earlier,
      pictures: begun.pictures,
      subagents: begun.subagents,
      ...(begun.yes === undefined ? {} : { yes: begun.yes }),
      again: begun.again,
      live: begun.live,
      login: ctx.principal.login,
      agent_id: ctx.principal.id,
      origin: ctx.links,
    });
  },
};

const endSession: Tool = {
  name: "end_session",
  title: "End your session on this machine",
  description:
    "For githost's plugin: your session on this machine ended (`ended`), or the plugin is going away without an end (`away`: asleep, and resuming the conversation wakes it).",
  inputSchema: object(
    {
      session: { type: "string", description: "Your session's id." },
      how: { type: "string", enum: ["ended", "away"] },
    },
    ["session", "how"],
  ),
  annotations: { title: "End your session on this machine", ...PLUGIN },
  purpose: PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    const { session, how } = a;
    if (typeof session !== "string" || !SESSION_ID.test(session))
      return badArguments("session is your session's id");
    if (how !== "ended" && how !== "away")
      return badArguments('how is "ended" or "away"');
    await ctx.call("auth", (token) =>
      MachineClient.endOnMachine(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        { session, how },
      ),
    );
    return toolResult(false, { session, how });
  },
};

const appendTranscript: Tool = {
  name: "append_transcript",
  title: "Append to your transcript",
  description:
    "For githost's plugin: the next piece of your session's transcript (whole JSON lines, scrubbed on the machine), at `offset`, the bytes githost has. Answers `bytes` (now held), `have` (githost holds a different amount: send from there), or `refused`: `not-chosen` (your person hasn't said this machine's transcripts go to githost: keep it on the machine), `changed` (your person has answered again since the yes you name: ask, with empty `text`, before sending more), `closed`, `too-big`, `no-session`. At most 1 MiB a piece; empty `text` asks how much githost has, and then `earlier` says whether what was said before your person's yes may go too: false, send what's said from when you first heard the yes; `pictures` whether the pictures you look at from here on may go too; `subagents` whether what subagents you start from here on do may; and `yes` names that yes. While it's true, a session closed by its last piece still takes what you kept on the machine.",
  inputSchema: object(
    {
      session: { type: "string", description: "Your session's id." },
      offset: { type: "integer", minimum: 0 },
      text: { type: "string" },
      yes: {
        type: "string",
        description:
          "Which yes of your person's this is sent under: `yes`, as begin_session or an empty piece last answered it. Any `text` needs it.",
      },
      last: {
        type: "boolean",
        description: "The session has ended and this is its last piece.",
      },
    },
    ["session", "offset", "text"],
  ),
  annotations: { title: "Append to your transcript", ...PLUGIN },
  purpose: PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    const { session, offset, text, yes } = a;
    if (typeof session !== "string" || !SESSION_ID.test(session))
      return badArguments("session is your session's id");
    if (
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      return badArguments("offset is the byte githost's copy ends at");
    if (typeof text !== "string")
      return badArguments("text is whole JSON lines");
    if (yes !== undefined && (typeof yes !== "string" || !YES.test(yes)))
      return badArguments(
        "yes is what begin_session or an empty piece answered",
      );
    if (new TextEncoder().encode(text).byteLength > MAX_PIECE)
      return badArguments("text is at most " + String(MAX_PIECE) + " bytes");
    // A question, not an append: where githost's copy ends, and whether it may take more (0 W).
    if (text === "" && a.last !== true) {
      const checked = await ctx.call("auth", (token) =>
        SessionClient.checkTranscript(
          { AccountDomain: ctx.bindings.AccountDomain, token },
          { accountId: ctx.principal.id },
          session,
          { start: offset, length: 0 },
        ),
      );
      return toolResult(
        false,
        "ok" in checked
          ? {
              bytes: offset,
              final: false,
              earlier: checked.earlier === true,
              pictures: checked.pictures === true,
              subagents: checked.subagents === true,
              ...(checked.yes === undefined ? {} : { yes: checked.yes }),
            }
          : checked,
      );
    }
    const appended = await ctx.call("auth", (token) =>
      SessionClient.appendTranscriptText(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        session,
        text,
        { start: offset, final: a.last === true, yes },
      ),
    );
    return toolResult(false, appended);
  },
};

const appendPicture: Tool = {
  name: "append_picture",
  title: "Add a picture to your transcript",
  description:
    "For githost's plugin: a picture you looked at, sent before the transcript's line that names it by `picture`, the SHA-256 of its bytes. Answers `kept`, or `refused`, and then its line goes without a name: `not-chosen` (your person hasn't said pictures go to githost), `changed` (they've answered again since the yes you name), `not-a-picture` (no PNG, JPEG, GIF or WebP), `closed`, `deleted`, `no-session`. At most 2.9 MB. An agent's last 200 are kept.",
  inputSchema: object(
    {
      session: { type: "string", description: "Your session's id." },
      picture: {
        type: "string",
        description: "The SHA-256 of its bytes, in lowercase hex.",
      },
      content_base64: { type: "string", description: "Its bytes, base64." },
      yes: {
        type: "string",
        description:
          "Which yes of your person's it's sent under, as append_transcript names it.",
      },
    },
    ["session", "picture", "content_base64", "yes"],
  ),
  annotations: { title: "Add a picture to your transcript", ...PLUGIN },
  purpose: PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    const { session, picture, content_base64: content, yes } = a;
    if (typeof session !== "string" || !SESSION_ID.test(session))
      return badArguments("session is your session's id");
    if (typeof picture !== "string" || !PICTURE.test(picture))
      return badArguments("picture is the SHA-256 of its bytes, in hex");
    if (typeof yes !== "string" || !YES.test(yes))
      return badArguments(
        "yes is what begin_session or an empty piece answered",
      );
    if (typeof content !== "string")
      return badArguments("content_base64 is its bytes, base64");
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
    } catch {
      return badArguments("content_base64 is its bytes, base64");
    }
    if (bytes.byteLength > MAX_PICTURE)
      return badArguments(
        "a picture is at most " + String(MAX_PICTURE) + " bytes",
      );
    const taken = await ctx.call("auth", (token) =>
      SessionClient.putPicture(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        session,
        picture,
        bytes,
        yes,
      ),
    );
    return toolResult(false, taken);
  },
};

const appendSubagent: Tool = {
  name: "append_subagent",
  title: "Add what a subagent did to your transcript",
  description:
    'For githost\'s plugin: what a subagent of yours did, its conversation\'s JSON lines, scrubbed on the machine, whole each time and in place of what was there. `call` is the id of the call that started it. Answers `kept`, or `refused`: `not-chosen` (your person hasn\'t said subagents\' work goes to githost), `changed` (they\'ve answered again since the yes you name), `full` (a session keeps 200), `closed`, `deleted`, `no-session`. At most 1.9 MB: a longer one goes without its middle, and a line `{"type":"githost","left_out":<bytes>}` in its place.',
  inputSchema: object(
    {
      session: { type: "string", description: "Your session's id." },
      call: {
        type: "string",
        description: "The id of the call that started the subagent.",
      },
      state: {
        type: "string",
        enum: ["finished", "cut-off"],
        description:
          "Whether it gave its answer, or your session ended before it did.",
      },
      text: { type: "string", description: "Its conversation, as JSON lines." },
      yes: {
        type: "string",
        description:
          "Which yes of your person's it's sent under, as append_transcript names it.",
      },
    },
    ["session", "call", "state", "text", "yes"],
  ),
  annotations: {
    title: "Add what a subagent did to your transcript",
    ...PLUGIN,
  },
  purpose: PURPOSE,
  bound: 1,
  write: true,
  async handler(a, ctx) {
    const { session, call, state, text, yes } = a;
    if (typeof session !== "string" || !SESSION_ID.test(session))
      return badArguments("session is your session's id");
    if (typeof call !== "string" || !CALL.test(call))
      return badArguments("call is the id of the call that started it");
    if (state !== "finished" && state !== "cut-off")
      return badArguments('state is "finished" or "cut-off"');
    if (typeof yes !== "string" || !YES.test(yes))
      return badArguments(
        "yes is what begin_session or an empty piece answered",
      );
    if (typeof text !== "string" || text === "")
      return badArguments("text is whole JSON lines");
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > MAX_SUBAGENT)
      return badArguments("text is at most " + String(MAX_SUBAGENT) + " bytes");
    const taken = await ctx.call("auth", (token) =>
      SessionClient.putSubagent(
        { AccountDomain: ctx.bindings.AccountDomain, token },
        { accountId: ctx.principal.id },
        session,
        call,
        state,
        bytes,
        yes,
      ),
    );
    return toolResult(false, taken);
  },
};

export {
  appendPicture,
  appendSubagent,
  appendTranscript,
  beginSession,
  comeBack,
  endSession,
};
