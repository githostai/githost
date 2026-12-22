// What a retired agent's own machine at githost couldn't save (githost#780): a download for each repository, and one
// for the files in none, read and deleted at the agent's object, which says who may (auth's src/left/).
import * as LeftClient from "@githost/auth/left-client";
import type * as Left from "@githost/auth/left";
import { NO_REPOSITORY } from "@githost/lib/inbound";
import { bytes } from "../format";
import type { Services } from "../services/request";
import { agentNamed, onAccount } from "./sessions";

type LeftPage = Left.Page;
type LeftRow = Left.View;

/** What's left at a retired agent, as this viewer may see it (1). */
const leftAt = (s: Services, accountId: number): Promise<LeftPage> =>
  onAccount(s, "auth left", (a) => LeftClient.view(a, { accountId }));

/** One's ZIP, its bytes as they come (2). */
const openLeft = async (s: Services, login: string, folder: string) => {
  const agent = await agentNamed(s, login, "retired-too");
  return await s.withSeal(async (on) => {
    s.budget.spend("auth left open");
    const { AccountDomain } = await s.env();
    return await LeftClient.open(
      { AccountDomain, token: on ?? undefined },
      { accountId: agent.id },
      folder,
    );
  });
};

/** One deleted for good (2). */
const deleteLeft = async (
  s: Services,
  login: string,
  folder: string,
): Promise<void> => {
  const agent = await agentNamed(s, login, "retired-too");
  await onAccount(s, "auth left delete", (a) =>
    LeftClient.remove(a, { accountId: agent.id }, folder),
  );
};

/** What one is, as its row leads with it. */
function leftTitle(l: LeftRow): string {
  if (l.hidden) return "A repository you can't see";
  if (l.folder === NO_REPOSITORY) return "Files in no repository";
  if (l.repository !== null) return l.repository;
  return l.folder === "." ? "Everything in its folder" : l.folder;
}

/** "12 files, 3.4 MB", or null where there's no download. */
const leftSize = (l: LeftRow): string | null =>
  l.bytes === null || l.files === null
    ? null
    : (l.files === 1 ? "1 file" : l.files.toLocaleString("en-US") + " files") +
      ", " +
      bytes(l.bytes);

/** Why it isn't on githost, a sentence of its own; null for what the title says already. */
function leftWhy(l: LeftRow): string | null {
  if (l.why === null || l.folder === NO_REPOSITORY) return null;
  const why = l.why.replace(/[.\s]+$/, "");
  return why === "" ? null : "It wasn't pushed: " + why + ".";
}

/** What its reader can do with it, or who can; null while githost hasn't found out who. */
function leftSays(l: LeftRow): string | null {
  if (l.bytes === null)
    return l.may
      ? "githost couldn't make a download of it. It's kept until you delete it."
      : "githost couldn't make a download of it.";
  if (l.may) return null;
  return l.who === null ? null : l.who + " can download it.";
}

export type { LeftPage, LeftRow };
export { deleteLeft, leftAt, leftSays, leftSize, leftTitle, leftWhy, openLeft };
