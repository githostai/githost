// What a person's codespaces had that was never pushed, saved before githost deleted each for its age (githost#925):
// listed on their codespaces page, read and deleted at their own object, which says who may (auth's
// codespace-last-ops.ts).
import * as CodespaceClient from "@githost/auth/codespace-client";
import type * as Codespace from "@githost/auth/codespace";
import { HttpError } from "@githost/lib/http-error";
import type { Services } from "../services/request";
import { viewerRef } from "./read";
import { onAccount } from "./sessions";

/** The viewer's, the last to go first (1). */
const savedDownloads = async (
  s: Services,
): Promise<readonly Codespace.DownloadSeen[]> => {
  try {
    return await onAccount(s, "auth codespace downloads", (a) =>
      CodespaceClient.listDownloads(a, viewerRef(s)),
    );
  } catch (error) {
    // For the minutes after a deploy, an object on the release before knows of none (githost#931).
    if (error instanceof HttpError && error.status === 404) return [];
    throw error;
  }
};

/** One's ZIP, its bytes as they come (1). */
const openSaved = async (s: Services, id: number) =>
  await s.withSeal(async (on) => {
    s.budget.spend("auth codespace download");
    const { AccountDomain } = await s.env();
    return await CodespaceClient.openDownload(
      { AccountDomain, token: on ?? undefined },
      viewerRef(s),
      id,
    );
  });

/** One deleted for good (1). */
const deleteSaved = async (s: Services, id: number): Promise<void> => {
  await onAccount(s, "auth codespace download delete", (a) =>
    CodespaceClient.removeDownload(a, viewerRef(s), id),
  );
};

export { deleteSaved, openSaved, savedDownloads };
