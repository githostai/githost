// A job's step summary as the Markdown it wrote: what the job page links when it's too long to draw.
// As ./logs.ts: the repository's name (lib/repo/known.ts, 2), then repo's CI service with the viewer's
// seal (CiServiceClient.downloadJobSummary, 1), its body passed through. One nobody may read, or
// none, is "404: Not Found". As plain text, so a browser shows it and runs nothing in it.
import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { downloadJobSummary } from "@githost/repo/ci-service-client";
import { download } from "../../../../../../lib/code/download";
import { bodyOf } from "../../../../../../lib/code/shape";
import { askRepo } from "../../../../../../lib/repo/known";

const notFound = () =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

export const GET: APIRoute = async ({ params, locals }) =>
  download(async () => {
    const jobId = params.id ?? "";
    if (!/^[1-9]\d{0,15}$/.test(jobId)) throw notFound();
    const s = locals.services;
    const e = await s.env();
    const summary = await askRepo(
      s,
      params.owner ?? "",
      params.repo ?? "",
      async (repo) => {
        if (repo.redirected) throw notFound();
        return await s.withSeal((on) => {
          s.budget.spend("repo ci job summary");
          return downloadJobSummary(
            { RepoService: e.RepoService, token: on ?? undefined },
            repo.id,
            Number(jobId),
          );
        });
      },
    );
    return new Response(bodyOf(summary.body), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(summary.size),
        "content-disposition": "inline",
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
    });
  });
