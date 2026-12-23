// A delete that says it can be undone, asked of an object still on release 57's code, which would delete for good:
// nothing is deleted, and the refusal says to try again (githost/githost#885, projects-client.ts requireRestores).
import { describe, expect, it } from "vitest";
import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "../src/projects/projects-client.ts";
import type * as Projects from "../src/projects/projects.ts";

const VIEW = { project: { id: 7, title: "Plan" } };

/** A Project's object that answers each `METHOD /path` with a status, 200 where none is given; and what it was asked. */
function objectOf(statuses: Readonly<Record<string, number>>): {
  readonly access: Projects.ProjectAccess;
  readonly asked: string[];
} {
  const asked: string[] = [];
  const stub = {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const key = request.method + " " + new URL(request.url).pathname;
      asked.push(key);
      const status = statuses[key] ?? 200;
      return Promise.resolve(
        Response.json(status === 200 ? VIEW : { message: "refused" }, {
          status,
        }),
      );
    },
  };
  return {
    access: { ProjectDomain: { getByName: () => stub }, token: undefined },
    asked,
  };
}

const refusal = async (p: Promise<unknown>): Promise<HttpError> => {
  const e: unknown = await p.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(e instanceof HttpError)) throw new Error("not refused: " + String(e));
  return e;
};

const DELETES = [
  ["a Project", "DELETE /", ProjectsClient.remove],
  [
    "a field",
    "DELETE /fields/3",
    (a: Projects.ProjectAccess, id: number) =>
      ProjectsClient.deleteField(a, id, 3),
  ],
] as const;

describe.each(DELETES)("deleting %s", (_what, wrote, remove) => {
  it("is refused, with nothing deleted, while its object has no way to restore it", async () => {
    const { access, asked } = objectOf({ "GET /fields/deleted": 404 });
    const e = await refusal(remove(access, 7));
    expect(e.status).toBe(422);
    expect(e.message).toContain("Nothing was deleted: try again");
    expect(asked).toEqual(["GET /fields/deleted", "GET /"]);
  });

  it("goes through on an object that can restore it", async () => {
    const { access, asked } = objectOf({});
    await remove(access, 7);
    expect(asked).toEqual(["GET /fields/deleted", wrote]);
  });

  it("is a 404 where the Project isn't there for the caller", async () => {
    const { access, asked } = objectOf({
      "GET /fields/deleted": 404,
      "GET /": 404,
    });
    expect((await refusal(remove(access, 7))).status).toBe(404);
    expect(asked).not.toContain(wrote);
  });

  it("deletes nothing when it couldn't find out", async () => {
    const { access, asked } = objectOf({ "GET /fields/deleted": 503 });
    expect((await refusal(remove(access, 7))).status).toBe(503);
    expect(asked).not.toContain(wrote);
  });

  it("leaves a refusal of who's asking to the delete itself", async () => {
    const { access } = objectOf({ "GET /fields/deleted": 403, [wrote]: 403 });
    expect((await refusal(remove(access, 7))).status).toBe(403);
  });
});
