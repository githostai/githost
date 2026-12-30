// The github-import aspect's messages, each the only thing that queues the next: github-import/step, the next page of the
// copy that's running, and github-import/files, its next few files in Git LFS.
import type * as Queue from "@githost/lib/queue";
import type * as Repo from "../repo/repo.ts";
import type * as GithubCode from "./github-code.ts";
import * as GithubFilesOps from "./github-files-ops.ts";
import * as GithubImportOps from "./github-import-ops.ts";

type GithubImportMessage = GithubCode.StepMessage | GithubCode.FilesMessage;

async function receiveGithubImportMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: GithubImportMessage,
): Promise<void> {
  await GithubImportOps.step(
    { context: access.context, claims: undefined, iss: undefined },
    message,
  );
}

const githubImportPolicies: Queue.Policies<GithubImportMessage> = {
  "github-import/step": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A page of a copy from GitHub, and the only thing that queues the next: lost, the copy would say it's running for good. GitHub's refusals and trouble are recorded on the import's row; a throw is the owner's Tenant not answering, or a bug, and is tried again from the same place.",
    // The code landing: whether whoever began it still may (1, and 1 for its branches), githost tokens in it sent to be ended
    // (2), the rest of its room (1) and the default branch's mods (2). Its fetch's start is 5, and a page is at most 5:
    // Whether whoever began it still may (1), and GitHub, asked once, and once more with the first page and at the end of
    // the releases (2 each: auth, then GitHub itself where githost has no app there).
    cost: 7,
    rows: {
      read: 60,
      written: 40,
      // A page's items, with each label its issues carry (at most 100 issues of 100 labels) or each line
      // comment its reviews were waited for by.
      each: { read: 20, written: 20, most: 10_100 },
    },
  },
  "github-import/files": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "The next few files that a copied project keeps in Git LFS, and the only thing that queues the ones after and then the rest of the copy: lost, it would say it's running for good. GitHub's refusals and trouble are recorded for each file; a throw is the owner's Tenant not answering, or a bug, and is tried again from the same place.",
    // Whether whoever began it still may (1), GitHub's word on where the files are (1), the room for them (1), and each
    // asked for and stored (2).
    cost: 3 + 2 * GithubFilesOps.FILES,
    rows: {
      read: 80,
      written: 40,
      // A file brought, or one of those left or asked for again together.
      each: { read: 30, written: 20, most: 10_000 },
    },
  },
};

export type { GithubImportMessage as Message };
export {
  githubImportPolicies as policies,
  receiveGithubImportMessage as receive,
};
