// The transcript aspect's routes (backend-routing): at an agent's own object, a session's
// transcript, read by those who may read its sessions and appended by the runner that holds it.
import { HttpError } from "@githost/lib/http-error";
import type * as Account from "../account/account.ts";
import * as AccountOps from "../account/account-ops.ts";
import * as Session from "../session/session.ts";
import * as Transcript from "./transcript.ts";
import * as TranscriptChanges from "./transcript-changes.ts";
import * as TranscriptOps from "./transcript-ops.ts";

const tooBig = (max: number): HttpError =>
  new HttpError({
    status: 413,
    type: "too-big",
    message: "At most " + String(max) + " bytes",
  });

/** GET /transcripts/:session?from=. */
async function getTranscript(
  access: Account.ContextAccess,
  session: string,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    await TranscriptOps.readTranscript(access, session, url.searchParams),
  );
}

/** GET /answers?of=<session>.<delivery>,…. */
async function getAnswers(
  access: Account.ContextAccess,
  url: URL,
): Promise<Response> {
  return AccountOps.json(
    // Whether the reader is still in the organization is asked once for all the sessions named.
    await TranscriptOps.readAnswers(
      { ...access, asked: new Map() },
      url.searchParams,
      Date.now(),
    ),
  );
}

/**
 * GET /transcripts/:session/whole: the whole transcript, streamed from its one R2 object (1), with
 * where its bytes start and end, where the transcript ends now and whether the session closed; 202 with how far it's assembled
 * while it isn't yet (program#390).
 */
async function getWhole(
  access: Account.ContextAccess,
  session: string,
): Promise<Response> {
  const state = await TranscriptOps.askWhole(access, session, Date.now());
  if (!state.ready) return AccountOps.json(state, 202);
  const headers = new Headers({
    "content-type": "application/x-ndjson",
    "x-githost-transcript-from": String(state.from),
    "x-githost-transcript-to": String(state.to),
    "x-githost-transcript-now": String(state.now),
    "x-githost-transcript-complete": String(state.final),
  });
  if (state.objectKey === null) {
    headers.set("content-length", "0");
    return new Response(null, { headers });
  }
  const object = await access.context.env.transcripts.get(state.objectKey);
  if (object === null)
    throw new HttpError({
      status: 410,
      type: "gone",
      message: "The whole transcript was let go; ask again to assemble it",
    });
  headers.set("content-length", String(object.size));
  return new Response(object.body, { headers });
}

/** DELETE /transcripts/:session. */
async function deleteTranscript(
  access: Account.ContextAccess,
  session: string,
): Promise<Response> {
  await TranscriptOps.deleteTranscript(access, session, Date.now());
  return new Response(null, { status: 204 });
}

/** PUT /transcripts/:session. */
async function putTranscript(
  access: Account.ContextAccess,
  session: string,
  request: Request,
): Promise<Response> {
  const body = TranscriptOps.parseCheckBody(await AccountOps.readJson(request));
  return AccountOps.json(
    await TranscriptOps.checkTranscript(access, session, body, Date.now()),
  );
}

/**
 * A body of at most `max` bytes, read from its stream: a Content-Length past `max` is refused before
 * anything is read, and the stream is cancelled as soon as it passes `max`, whatever the header
 * said (or with none), so no more than `max` and one chunk is ever held.
 */
async function readCapped(request: Request, max: number): Promise<ArrayBuffer> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && Number(declared) > max) throw tooBig(max);
  if (request.body === null) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const read = await reader.read();
    if (read.done) break;
    const value: unknown = read.value;
    if (!(value instanceof Uint8Array))
      throw new HttpError({
        status: 422,
        type: "invalid",
        message: "An append's body is bytes",
      });
    length += value.byteLength;
    if (length > max) {
      await reader.cancel();
      throw tooBig(max);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes.buffer;
}

/** POST /transcripts/:session?start=&final=: the part's bytes, at most MAX_PIECE. */
async function postTranscript(
  access: Account.ContextAccess,
  session: string,
  url: URL,
  request: Request,
): Promise<Response> {
  const bytes = await readCapped(request, Transcript.MAX_PIECE);
  return AccountOps.json(
    await TranscriptOps.appendTranscript(
      access,
      session,
      url.searchParams,
      bytes,
      Date.now(),
    ),
  );
}

/** PUT /transcripts/:session/changes: at most MAX_CHANGES_BYTES of JSON. */
async function putChanges(
  access: Account.ContextAccess,
  session: string,
  request: Request,
): Promise<Response> {
  const bytes = await readCapped(request, TranscriptChanges.MAX_CHANGES_BYTES);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "The body is JSON",
    });
  }
  return AccountOps.json(
    await TranscriptOps.putChanges(access, session, body, Date.now()),
  );
}

/** GET /transcripts/:session/changes. */
async function getChanges(
  access: Account.ContextAccess,
  session: string,
): Promise<Response> {
  return AccountOps.json(await TranscriptOps.readChanges(access, session));
}

/** The path's picture: the SHA-256 of its bytes, in lowercase hex. */
function pictureOf(sha256: string): string {
  if (/^[0-9a-f]{64}$/.test(sha256)) return sha256;
  throw new HttpError({
    status: 404,
    type: "no-picture",
    message: "That picture isn't kept",
  });
}

/** PUT /transcripts/:session/pictures/:sha256?yes=: the picture's bytes, at most MAX_PIECE. */
async function putPicture(
  access: Account.ContextAccess,
  session: string,
  sha256: string,
  url: URL,
  request: Request,
): Promise<Response> {
  const name = pictureOf(sha256);
  const bytes = await readCapped(request, Transcript.MAX_PIECE);
  return AccountOps.json(
    await TranscriptOps.putPicture(
      access,
      session,
      name,
      bytes,
      url.searchParams.get("yes") ?? undefined,
      Date.now(),
    ),
  );
}

/** GET /transcripts/:session/pictures/:sha256: its bytes, streamed from R2 (1). */
async function getPicture(
  access: Account.ContextAccess,
  session: string,
  sha256: string,
): Promise<Response> {
  const { picture, body } = await TranscriptOps.readPicture(
    access,
    session,
    pictureOf(sha256),
  );
  return new Response(body, {
    headers: {
      "content-type": picture.type,
      "content-length": String(picture.bytes),
    },
  });
}

/** The path's call: an id as Claude's API gives one. */
function callOf(call: string): string {
  if (/^[A-Za-z0-9_-]{1,128}$/.test(call)) return call;
  throw TranscriptOps.noSubagent();
}

/** PUT /transcripts/:session/subagents/:call?state=&yes=: its conversation's lines, at most MAX_PIECE. */
async function putSubagent(
  access: Account.ContextAccess,
  session: string,
  call: string,
  url: URL,
  request: Request,
): Promise<Response> {
  const callId = callOf(call);
  const state = url.searchParams.get("state");
  if (state !== "finished" && state !== "cut-off")
    throw new HttpError({
      status: 422,
      type: "invalid",
      message: "state is finished or cut-off",
    });
  const bytes = await readCapped(request, Transcript.MAX_PIECE);
  return AccountOps.json(
    await TranscriptOps.putSubagent(
      access,
      session,
      callId,
      state,
      new Uint8Array(bytes),
      url.searchParams.get("yes") ?? undefined,
      Date.now(),
    ),
  );
}

/** GET /transcripts/:session/subagents/:call: the same lines, streamed from R2 (1). */
async function getSubagent(
  access: Account.ContextAccess,
  session: string,
  call: string,
): Promise<Response> {
  const { subagent, body } = await TranscriptOps.readSubagent(
    access,
    session,
    callOf(call),
  );
  return new Response(body, {
    headers: {
      "content-type": "application/x-ndjson",
      "content-length": String(subagent.bytes),
      [Session.SUBAGENT_STATE]: subagent.state,
    },
  });
}

export {
  getSubagent,
  putSubagent,
  getPicture,
  putPicture,
  getChanges,
  putChanges,
  deleteTranscript,
  getAnswers,
  getTranscript,
  getWhole,
  postTranscript,
  putTranscript,
  readCapped,
};
