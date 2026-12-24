// A pull request's page asks this, same origin, when its base has changed since its reader reviewed it:
// `GET /-/read/base-since?repo=<owner/name>&base=<the commit they read>&head=<its newest>&onto=<its base now>&was=<the
// commit of its base then>` answers {text, whole}: what merging it does now that it didn't, in words
// (@githost/repo/pulls-base-differs), or, with `whole`, that githost can't tell. The review form says it beside Approve
// (components/collab/ReviewForm.astro).
//
// It's a read of its own, since merging both in memory can take a while, and the page says that the base changed without
// it. A repository the viewer can't read answers an error; signed out, 401 (the middleware).
//
// Bounds, in subrequests: 1 (the comparison, over repo's /code).
import * as BaseDiffers from "@githost/repo/pulls-base-differs";
import type { APIRoute } from "astro";
import { ApiError } from "../../../lib/api";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const GET: APIRoute = async ({ url, locals }) => {
  const asked = (name: string): string => url.searchParams.get(name) ?? "";
  const [repo, base, head, onto, wasOnto] = [
    asked("repo"),
    asked("base"),
    asked("head"),
    asked("onto"),
    asked("was"),
  ];
  if ([repo, base, head, onto, wasOnto].includes(""))
    return json(400, {
      message: "repo, base, head, onto and was are required",
    });
  try {
    const compared = await (
      await locals.services.code()
    ).compare(repo, { base, head, onto, wasOnto });
    return json(
      200,
      BaseDiffers.differs(compared, { onto, sameCommits: base === head }),
    );
  } catch (e) {
    if (e instanceof ApiError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};
