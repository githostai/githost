// The changelog's feed, prerendered with the page: a static file, no Worker call.
import type { APIRoute } from "astro";
import { getCollection } from "astro:content";
import { feedXml } from "../../lib/changelog-feed";

export const prerender = true;

export const GET: APIRoute = async () => {
  const entries = await getCollection("changelog");
  return new Response(
    feedXml(
      entries.map((e) => {
        if (e.rendered === undefined)
          throw new Error(`changelog entry ${e.id} has no rendered text`);
        return { id: e.id, ...e.data, html: e.rendered.html };
      }),
    ),
    { headers: { "content-type": "application/atom+xml; charset=utf-8" } },
  );
};
