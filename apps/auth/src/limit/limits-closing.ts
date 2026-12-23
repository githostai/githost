// LimitDomain's namespace as auth binds it: what every front has of it (@githost/lib/limits), and what only auth
// uses, a limit closed until a time.
import type { LimitName, LimitNamespace } from "@githost/lib/limits";

interface ClosingLimits extends LimitNamespace {
  getByName(key: string): ReturnType<LimitNamespace["getByName"]> & {
    close(limit: LimitName, until: number): Promise<void>;
    closedUntil(limit: LimitName): Promise<number>;
  };
}

export type { ClosingLimits };
