// RepoService's export, as a typed client (backend-client) for api: on S(api, export) acting on
// the caller's seal (export-service.ts). Server-only: an object streams through, so it types with
// Workers' own Response.
import type { Response as WorkersResponse } from "@cloudflare/workers-types";
import { formatAuthorization } from "@githost/lib/domain-fetch";
import {
  type DomainStreamStub,
  fetchDomainStream,
} from "@githost/lib/domain-fetch-stream";
import { fromHttpErrorResponse } from "@githost/lib/http-error";
import { pathSegment as seg } from "../client-url.ts";
import type { Manifest, ObjectsPage, Page, Preparing } from "./export.ts";

interface ExportAccess {
  readonly RepoService: DomainStreamStub;
  readonly token: string;
}

const base = (owner: string, name: string): string =>
  "https://repo/export/" + seg(owner) + "/" + seg(name);

async function call(
  access: ExportAccess,
  url: string,
  method = "GET",
): Promise<WorkersResponse> {
  const res = await fetchDomainStream(access.RepoService, url, {
    method,
    headers: formatAuthorization(access.token),
  });
  if (!res.ok) throw await fromHttpErrorResponse(res);
  return res;
}

/**
 * `POST /export/:owner/:name`: a snapshot started (members:admin), any open one replaced. Its
 * manifest, or that it's still preparing (202): read its manifest until it's there.
 */
async function start(
  access: ExportAccess,
  owner: string,
  name: string,
): Promise<Manifest | Preparing> {
  return (await call(access, base(owner, name), "POST")).json<
    Manifest | Preparing
  >();
}

/** `GET …/:id`: the open snapshot's manifest, or that it's still preparing (202). */
async function manifest(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
): Promise<Manifest | Preparing> {
  return (await call(access, base(owner, name) + "/" + seg(id))).json<
    Manifest | Preparing
  >();
}

/** `DELETE …/:id`: the snapshot ended. */
async function drop(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
): Promise<void> {
  await call(access, base(owner, name) + "/" + seg(id), "DELETE");
}

/** `GET …/:id/tables/:table?after=`: a page of a table at the moment. */
async function page(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
  table: string,
  after: string,
): Promise<Page> {
  return (
    await call(
      access,
      base(owner, name) +
        "/" +
        seg(id) +
        "/tables/" +
        seg(table) +
        "?after=" +
        encodeURIComponent(after),
    )
  ).json<Page>();
}

/** `GET …/:id/objects?prefix=&cursor=`: a page of the objects under one of the manifest's prefixes. */
async function objects(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
  prefix: string,
  cursor: string,
): Promise<ObjectsPage> {
  const q = new URLSearchParams({ prefix });
  if (cursor !== "") q.set("cursor", cursor);
  return (
    await call(
      access,
      base(owner, name) + "/" + seg(id) + "/objects?" + q.toString(),
    )
  ).json<ObjectsPage>();
}

/** `GET …/:id/object?path=`: one object's bytes, streamed. */
async function object(
  access: ExportAccess,
  owner: string,
  name: string,
  id: string,
  path: string,
): Promise<WorkersResponse> {
  return await call(
    access,
    base(owner, name) +
      "/" +
      seg(id) +
      "/object?" +
      new URLSearchParams({ path }).toString(),
  );
}

/** What a start or a manifest read answers: the manifest, or that it's still preparing. */
type Started = Manifest | Preparing;

export type { ExportAccess, Started };
export { drop, manifest, object, objects, page, start };
