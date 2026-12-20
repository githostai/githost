// Each Domain's alarm budget (src/routes.ts ALARM_BUDGETS) covers its costliest message type: a type that costs
// more than the budget would never run, and its queue would hold it at the head forever.
import { describe, expect, it } from "vitest";
import { maxCost } from "@githost/lib/queue-ops";
import { ALARM_BUDGETS } from "../src/routes.ts";
import * as InboxActor from "../src/inbox/inbox-actor.ts";
import * as RepoMessages from "../src/repo/repo-messages.ts";
import { POLICIES as RUNNER_QUEUE_POLICIES } from "../src/runner-queue/runner-queue-domain.ts";
import * as TenantMessages from "../src/tenant/tenant-messages.ts";

describe("each Domain's alarm budget", () => {
  it("covers its costliest message type", () => {
    expect(maxCost(RepoMessages.policies)).toBeLessThanOrEqual(
      ALARM_BUDGETS.RepoDomain,
    );
    expect(maxCost(TenantMessages.policies)).toBeLessThanOrEqual(
      ALARM_BUDGETS.TenantDomain,
    );
    expect(maxCost(RUNNER_QUEUE_POLICIES)).toBeLessThanOrEqual(
      ALARM_BUDGETS.RunnerQueueDomain,
    );
    expect(maxCost(InboxActor.policies)).toBeLessThanOrEqual(
      ALARM_BUDGETS.InboxDomain,
    );
  });
});
