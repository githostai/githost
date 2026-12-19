// A repository as a profile lists it (lib/account/profile.ts reads them).

export interface AccountRepo {
  /** `owner/name`. */
  fullName: string;
  name: string;
  private: boolean;
  description: string | null;
  pushedAt: number | null;
  /** The viewer's permissions on it, when the API sends them. */
  permissions: {
    admin: boolean;
    maintain: boolean;
    push: boolean;
    triage: boolean;
    pull: boolean;
  } | null;
}
