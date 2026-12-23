// Each Domain's alarm budget (src/routes.ts ALARM_BUDGETS) covers its costliest message type: a type that costs
// more than the budget would never run, and its queue would hold it at the head forever. Each message
// is also charged its own Reads' found() retry (RunnerQueueDomain's read no directory).
import { describe, expect, it } from "vitest";
import { FOUND_RETRIES } from "@githost/directory/d1";
import { maxCost } from "@githost/lib/queue-ops";
import { TELL_STUCK_COST } from "@githost/directory/stuck";
import { ALARM_BUDGETS } from "../src/routes.ts";
import * as InboxActor from "../src/inbox/inbox-actor.ts";
import * as RepoMessages from "../src/repo/repo-messages.ts";
import { POLICIES as RUNNER_QUEUE_POLICIES } from "../src/runner-queue/runner-queue-domain.ts";
import * as TenantMessages from "../src/tenant/tenant-messages.ts";

describe("each Domain's alarm budget", () => {
  it("covers its costliest message type", () => {
    expect(maxCost(RepoMessages.policies, FOUND_RETRIES)).toBeLessThanOrEqual(
      ALARM_BUDGETS.RepoDomain - TELL_STUCK_COST,
    );
    expect(maxCost(TenantMessages.policies, FOUND_RETRIES)).toBeLessThanOrEqual(
      ALARM_BUDGETS.TenantDomain - TELL_STUCK_COST,
    );
    expect(maxCost(RUNNER_QUEUE_POLICIES)).toBeLessThanOrEqual(
      ALARM_BUDGETS.RunnerQueueDomain - TELL_STUCK_COST,
    );
    expect(maxCost(InboxActor.policies, FOUND_RETRIES)).toBeLessThanOrEqual(
      ALARM_BUDGETS.InboxDomain - TELL_STUCK_COST,
    );
  });
});
