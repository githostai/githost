// The claim an organization's owner stops somebody's codespace with (githost/program#474). The
// organization's Tenant signs it once it has checked the owner and the codespace, and the person's
// Account takes nothing else for that. Its purpose names the organization and the one codespace, and it
// acts `for` whoever pressed Stop.

/** What every such claim's purpose starts with: the Account's one route that takes them names it. */
const CODESPACE_STOP = "codespace-stop/";
// The organization in base 36, so the longest id and a codespace's leave room in a purpose's 64.
const PURPOSE = /^codespace-stop\/([0-9a-z]{1,11})\/([0-9a-z-]{1,40})$/;

interface CodespaceStop {
  readonly orgId: number;
  /** Its id in its person's Account. */
  readonly codespaceId: string;
}

const codespaceStopPurpose = (stop: CodespaceStop): string =>
  CODESPACE_STOP + stop.orgId.toString(36) + "/" + stop.codespaceId;

/** What a claim's purpose stops; undefined for any other purpose. */
function codespaceStopOf(purpose: string): CodespaceStop | undefined {
  const m = PURPOSE.exec(purpose);
  if (m?.[1] === undefined || m[2] === undefined) return undefined;
  const orgId = Number.parseInt(m[1], 36);
  return Number.isSafeInteger(orgId) && orgId > 0
    ? { orgId, codespaceId: m[2] }
    : undefined;
}

export type { CodespaceStop };
export { CODESPACE_STOP, codespaceStopOf, codespaceStopPurpose };
