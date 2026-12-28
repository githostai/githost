// Each documentation page as it was written, in Markdown, at its own address and .txt. An agent's fetching tool hands it a
// short summary of a web page, so a guide's ready-made messages never reached one that was sent there (githost#1111). This
// it can read whole with curl. A page's .md address goes to the page, for people who follow a file's link from GitHub.
// Prerendered, as the pages are, so it costs no Worker work.
import type { APIRoute } from "astro";
import { allPages } from "../../lib/docs/pages";

export const prerender = true;

export async function getStaticPaths() {
  return (await allPages()).map((page) => ({
    params: { slug: page.id },
    props: { markdown: page.markdown },
  }));
}

export const GET: APIRoute<{ markdown: string }> = ({ props }) =>
  new Response(props.markdown.trimStart(), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
