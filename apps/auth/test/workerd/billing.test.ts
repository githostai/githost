// Billing beyond its fixtures: a person buys "team" through Checkout, Stripe's signed event moves
// the plan once the queue re-reads the subscription, a repeat is a duplicate, and an event that
// isn't the account's is refused. Stripe is test/fake-stripe.ts.
import {
  SELF,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { reads } from "@githost/directory/d1";
import { describe, expect, it } from "vitest";
import { AccountDomain } from "../../src/account/account-domain.ts";
import * as BillingOps from "../../src/billing/billing-ops.ts";
import * as BillingSignature from "../../src/billing/billing-signature.ts";
import { AGENTS_FIXTURES } from "../fixtures/agents.ts";
import {
  ACCOUNTS,
  type Account as FixtureAccount,
} from "../fixtures/fixture.ts";
import {
  construct,
  makeWorld,
  principalSeal,
  sentTo,
  setMembers,
  stubOf,
} from "./replay.ts";
import { expectWithin, spentBy } from "./rows-spent.ts";

function field(value: unknown, ...path: string[]): unknown {
  let at: unknown = value;
  for (const key of path)
    at =
      typeof at === "object" && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

async function call(
  account: FixtureAccount,
  as: FixtureAccount,
  method: string,
  path: string,
  body: unknown = null,
): Promise<{ status: number; body: unknown }> {
  const response = await stubOf(account).fetch("https://auth" + path, {
    method,
    headers: {
      Authorization: "Bearer " + (await principalSeal(as, "session")),
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text === "" ? null : JSON.parse(text),
  };
}

/** Stripe's delivery of `event`, signed with the pool's webhook secret (or `secret`). */
async function deliver(
  event: unknown,
  secret = "whsec_fixture",
): Promise<{ status: number; body: unknown }> {
  const payload = JSON.stringify(event);
  const response = await SELF.fetch("https://auth/billing/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Stripe-Signature": await BillingSignature.sign(
        secret,
        payload,
        Math.floor(Date.now() / 1000),
      ),
    },
    body: payload,
  });
  return { status: response.status, body: await response.json() };
}

function subscriptionEvent(
  id: string,
  type: string,
  status: string,
  accountId: number,
  customer = "cus_" + String(accountId),
): unknown {
  return {
    id,
    type,
    data: {
      object: {
        id: "sub_" + status + "_" + String(accountId),
        customer,
        metadata: { githost_account_id: String(accountId) },
      },
    },
  };
}

/** The plans the person's Tenant was told they were given, in order. */
async function planFacts(): Promise<unknown[]> {
  const sent = await sentTo(env.TenantDomain, "t" + String(ACCOUNTS.person));
  return sent
    .filter((s) => s.path === "/replication/deliver")
    .flatMap((s) => {
      const events = field(s.body, "events");
      if (!Array.isArray(events)) return [];
      const list: unknown[] = events;
      return list;
    })
    .filter((e) => field(e, "type") === "account/plan")
    .map((e) => field(e, "assigned"));
}

describe("billing", () => {
  it("buys a plan through Checkout, and Stripe's events move it", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const before = await call("person", "person", "GET", "/billing");
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      plan: "free",
      hasCustomer: false,
      subscription: null,
      paymentFailedAt: null,
    });
    // The operator's unlisted plan isn't offered; the default is.
    const plans = field(before.body, "plans");
    expect(
      Array.isArray(plans) ? plans.map((p) => field(p, "name")) : [],
    ).toEqual(["free"]);
    expect(
      Array.isArray(plans) ? Object.keys(field(plans[0], "limits") ?? {}) : [],
      "each says what it includes",
    ).toEqual(["ciMinutes", "storage", "repositories", "agents"]);

    const checkout = await call(
      "person",
      "person",
      "POST",
      "/billing/checkout",
      {
        plan: "team",
        successUrl: "http://127.0.0.1/settings/billing?checkout=done",
        cancelUrl: "http://127.0.0.1/settings/billing?checkout=canceled",
      },
    );
    expect(checkout).toEqual({
      status: 201,
      body: {
        url:
          "https://checkout.stripe.test/cus_" +
          String(ACCOUNTS.person) +
          "/price_team",
      },
    });
    // The free plan has no price: nothing to buy.
    expect(
      (
        await call("person", "person", "POST", "/billing/checkout", {
          plan: "free",
          successUrl: "http://127.0.0.1/a",
          cancelUrl: "http://127.0.0.1/b",
        })
      ).status,
    ).toBe(422);

    const created = subscriptionEvent(
      "evt_1",
      "customer.subscription.created",
      "active",
      ACCOUNTS.person,
    );
    expect(await deliver(created)).toEqual({
      status: 200,
      body: { received: true, outcome: "queued" },
    });
    expect(await deliver(created)).toEqual({
      status: 200,
      body: { received: true, outcome: "duplicate" },
    });
    await runDurableObjectAlarm(stubOf("person"));
    const after = await call("person", "person", "GET", "/billing");
    expect(after.body).toMatchObject({
      plan: "team",
      hasCustomer: true,
      subscription: {
        status: "active",
        plan: "team",
        cancelAtPeriodEnd: false,
        currentPeriodEnd: 1_800_000_000,
      },
    });
    expect(await planFacts()).toEqual([null, "team"]);

    // A failed payment shows; the subscription ending puts the account back on the default.
    const failed = await deliver({
      id: "evt_2",
      type: "invoice.payment_failed",
      data: {
        object: {
          customer: "cus_" + String(ACCOUNTS.person),
          parent: {
            subscription_details: {
              subscription: "sub_past_due_" + String(ACCOUNTS.person),
              metadata: { githost_account_id: String(ACCOUNTS.person) },
            },
          },
        },
      },
    });
    expect(field(failed.body, "outcome")).toBe("queued");
    await runDurableObjectAlarm(stubOf("person"));
    expect(
      typeof field(
        (await call("person", "person", "GET", "/billing")).body,
        "paymentFailedAt",
      ),
    ).toBe("number");
    // The subscriptions lapse: the account is back on the default plan, and its Tenant hears it.
    for (const status of ["active", "past_due"]) {
      const id = "sub_" + status + "_" + String(ACCOUNTS.person);
      await fetch("https://stripe.test/test/subscriptions/" + id, {
        method: "POST",
        body: JSON.stringify({ status: "canceled" }),
      });
      await deliver(
        subscriptionEvent(
          "evt_end_" + status,
          "customer.subscription.deleted",
          status,
          ACCOUNTS.person,
        ),
      );
      await runDurableObjectAlarm(stubOf("person"));
    }
    const lapsed = await call("person", "person", "GET", "/billing");
    expect(lapsed.body).toMatchObject({
      plan: "free",
      subscription: { status: "canceled" },
    });
    expect(await planFacts()).toEqual([null, "team", "free"]);
    // The person heard both: the failed payment, then the lapse, newest first.
    const notices = await call("person", "person", "GET", "/notices");
    const titles = field(notices.body, "notices");
    expect(
      Array.isArray(titles)
        ? titles.map((n) => String(field(n, "title")).slice(0, 26))
        : [],
    ).toEqual(["The subscription to Team e", "A payment for Team failed."]);
    expect(
      field(
        (await call("person", "person", "GET", "/notice")).body,
        "notice",
        "url",
      ),
    ).toBe("/settings/billing");
    expect((await call("person", "agent", "GET", "/notice")).status).toBe(403);
    // Each notice reached the person's Inbox as its own AccountNotice thread.
    await runDurableObjectAlarm(stubOf("person"));
    const delivered = (
      await sentTo(env.InboxDomain, "i" + String(ACCOUNTS.person))
    )
      .filter((d) => d.path === "/deliver")
      .map((d) => [field(d.body, "subject", "type"), field(d.body, "reason")]);
    expect(delivered).toEqual([
      ["AccountNotice", "account"],
      ["AccountNotice", "account"],
    ]);
  });

  it("refuses an event that isn't the account's, a bad signature, and others' reads", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    // No customer recorded yet: refused, and recorded so a repeat is a duplicate.
    const early = await deliver(
      subscriptionEvent(
        "evt_9",
        "customer.subscription.created",
        "active",
        ACCOUNTS.person,
      ),
    );
    expect(field(early.body, "outcome")).toBe("refused");
    await call("person", "person", "POST", "/billing/checkout", {
      plan: "team",
      successUrl: "http://127.0.0.1/a",
      cancelUrl: "http://127.0.0.1/b",
    });
    const another = await deliver(
      subscriptionEvent(
        "evt_10",
        "customer.subscription.created",
        "active",
        ACCOUNTS.person,
        "cus_someone_else",
      ),
    );
    expect(field(another.body, "outcome")).toBe("refused");
    expect(
      (
        await deliver(
          subscriptionEvent(
            "evt_11",
            "customer.subscription.created",
            "active",
            ACCOUNTS.person,
          ),
          "whsec_wrong",
        )
      ).status,
    ).toBe(400);
    expect(
      field(
        (
          await deliver({
            id: "evt_12",
            type: "charge.refunded",
            data: { object: {} },
          })
        ).body,
        "outcome",
      ),
    ).toBe("ignored");

    // Someone else, and the person's agent, see no billing at all.
    expect((await construct("stranger")).status).toBe(201);
    expect((await call("person", "stranger", "GET", "/billing")).status).toBe(
      404,
    );
    expect((await construct("agent")).status).toBe(201);
    expect((await call("person", "agent", "GET", "/billing")).status).toBe(404);
  });

  it("is an organization's owners' to manage", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    expect((await call("org", "person", "GET", "/billing")).status).toBe(200);
    const portal = await call("org", "person", "POST", "/billing/portal", {
      returnUrl: "http://127.0.0.1/orgs/octo-org/settings",
    });
    // No customer until a first checkout.
    expect(portal.status).toBe(409);
    await call("org", "person", "POST", "/billing/checkout", {
      plan: "team",
      successUrl: "http://127.0.0.1/a",
      cancelUrl: "http://127.0.0.1/b",
    });
    expect(
      await call("org", "person", "POST", "/billing/portal", {
        returnUrl: "http://127.0.0.1/orgs/octo-org/settings",
      }),
    ).toEqual({
      status: 201,
      body: { url: "https://billing.stripe.test/cus_" + String(ACCOUNTS.org) },
    });
  });

  it("ends a deleted organization's plan: not renewed, kept until it's paid to, and canceled now where a payment failed (githost#862)", async () => {
    const orgId = String(ACCOUNTS.org);
    const event = (id: string, status: string) =>
      subscriptionEvent(
        id,
        "customer.subscription.updated",
        status,
        ACCOUNTS.org,
      );
    /** What Stripe says of a subscription now. */
    const atStripe = async (named: string): Promise<unknown> =>
      await (
        await fetch(
          `https://stripe.test/v1/subscriptions/sub_${named}_${orgId}`,
          {
            headers: { Authorization: "Bearer sk_test_fixture" },
          },
        )
      ).json();
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 12; i++) await runDurableObjectAlarm(stubOf("org"));
    };
    // The stand-in remembers a subscription from test to test, so these are this test's alone.
    for (const status of ["active", "past_due", "trialing", "unpaid"])
      await fetch(
        `https://stripe.test/test/subscriptions/sub_ends_${status}_${orgId}`,
        { method: "POST", body: JSON.stringify({ status }) },
      );
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    await setMembers("org", ["person"], []);
    await call("org", "person", "POST", "/billing/checkout", {
      plan: "team",
      successUrl: "http://127.0.0.1/a",
      cancelUrl: "http://127.0.0.1/b",
    });
    await deliver(event("evt_o1", "ends_active"));
    await settle();
    expect(await atStripe("ends_active")).toMatchObject({
      cancel_at_period_end: false,
    });

    expect((await call("org", "person", "PUT", "/deletion")).status).toBe(200);
    await settle();
    expect(await atStripe("ends_active")).toMatchObject({
      status: "active",
      cancel_at_period_end: true,
    });

    // What ending one reads and writes, as if Stripe hadn't been told yet.
    await fetch(
      `https://stripe.test/test/subscriptions/sub_ends_active_${orgId}`,
      { method: "POST", body: JSON.stringify({ status: "active" }) },
    );
    const spent = await runInDurableObject(
      stubOf("org"),
      async (instance, state) => {
        if (!(instance instanceof AccountDomain))
          throw new Error("not an Account");
        const context = instance.initContext(
          reads(env.directory),
          reads(env.signin),
        );
        if (context === undefined) throw new Error("not constructed");
        state.storage.sql.exec(
          "UPDATE BillingSubscription SET cancelAtPeriodEnd = 0",
        );
        return await spentBy(context, (c) => BillingOps.endNext(c));
      },
    );
    expectWithin("billing/end", spent);
    await settle();
    expect(await atStripe("ends_active")).toMatchObject({
      cancel_at_period_end: true,
    });

    // One whose payment failed is canceled now, so that Stripe stops trying the card.
    await deliver(event("evt_o2", "ends_past_due"));
    await settle();
    expect(await atStripe("ends_past_due")).toMatchObject({
      status: "canceled",
    });
    // Nor one Stripe gave up collecting for, which would go on making invoices.
    await deliver(event("evt_o4", "ends_unpaid"));
    await settle();
    expect(await atStripe("ends_unpaid")).toMatchObject({ status: "canceled" });
    // One bought as the organization was being deleted doesn't renew either.
    await deliver(event("evt_o3", "ends_trialing"));
    await settle();
    expect(await atStripe("ends_trialing")).toMatchObject({
      cancel_at_period_end: true,
    });

    // Restored, it has its plan for as long as that's paid for, and nothing buys it again.
    expect((await call("org", "person", "DELETE", "/deletion")).status).toBe(
      200,
    );
    await settle();
    expect((await call("org", "person", "GET", "/billing")).body).toMatchObject(
      {
        plan: "team",
        subscription: {
          cancelAtPeriodEnd: true,
          currentPeriodEnd: 1_800_000_000,
        },
      },
    );
    // Nobody was told that nothing was deleted.
    expect(
      field((await call("org", "person", "GET", "/notices")).body, "notices") ??
        [],
    ).toEqual([]);
  });

  it("leaves the plan of an organization restored before its end was asked for", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    await setMembers("org", ["person"], []);
    await call("org", "person", "POST", "/billing/checkout", {
      plan: "team",
      successUrl: "http://127.0.0.1/a",
      cancelUrl: "http://127.0.0.1/b",
    });
    const named = "sub_trial_" + String(ACCOUNTS.org);
    await fetch("https://stripe.test/test/subscriptions/" + named, {
      method: "POST",
      body: JSON.stringify({ status: "active" }),
    });
    await deliver(
      subscriptionEvent(
        "evt_r1",
        "customer.subscription.created",
        "trial",
        ACCOUNTS.org,
      ),
    );
    await runDurableObjectAlarm(stubOf("org"));
    expect((await call("org", "person", "PUT", "/deletion")).status).toBe(200);
    expect((await call("org", "person", "DELETE", "/deletion")).status).toBe(
      200,
    );
    for (let i = 0; i < 12; i++) await runDurableObjectAlarm(stubOf("org"));
    expect((await call("org", "person", "GET", "/billing")).body).toMatchObject(
      { plan: "team", subscription: { cancelAtPeriodEnd: false } },
    );
  });

  it("isn't sold a second subscription while Stripe has one this account hasn't heard of (githost#858)", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    const buy = async (): Promise<number> =>
      (
        await call("person", "person", "POST", "/billing/checkout", {
          plan: "team",
          successUrl: "http://127.0.0.1/a",
          cancelUrl: "http://127.0.0.1/b",
        })
      ).status;
    const set = async (status: string): Promise<void> => {
      await fetch(
        "https://stripe.test/test/subscriptions/sub_active_" +
          String(ACCOUNTS.person),
        { method: "POST", body: JSON.stringify({ status }) },
      );
    };
    expect(await buy()).toBe(201);
    // Not paid for: they may come back to it.
    expect(await buy()).toBe(201);
    // Paid, and Stripe's event not here yet.
    await set("active");
    expect(await buy()).toBe(409);
    await set("canceled");
    expect(await buy()).toBe(201);
  });

  it("delivers an organization's notice to every owner, a page at a time", async () => {
    await makeWorld(AGENTS_FIXTURES.create);
    expect((await construct("org")).status).toBe(201);
    // Nine more owners than the person: two pages.
    const others = Array.from({ length: 9 }, (_, i) => 9000 + i);
    await runInDurableObject(
      env.TenantDomain.getByName("t" + String(ACCOUNTS.org)),
      async (_instance, state) => {
        const owners = (await state.storage.get<number[]>("owners")) ?? [];
        await state.storage.put("owners", [...owners, ...others]);
      },
    );
    // A failed payment at the org: its notice goes to every owner.
    await call("org", "person", "POST", "/billing/checkout", {
      plan: "team",
      successUrl: "http://127.0.0.1/a",
      cancelUrl: "http://127.0.0.1/b",
    });
    const failed = await deliver({
      id: "evt_org",
      type: "invoice.payment_failed",
      data: {
        object: {
          customer: "cus_" + String(ACCOUNTS.org),
          parent: {
            subscription_details: {
              subscription: "sub_past_due_" + String(ACCOUNTS.org),
              metadata: { githost_account_id: String(ACCOUNTS.org) },
            },
          },
        },
      },
    });
    expect(field(failed.body, "outcome")).toBe("queued");
    // The event, then the notice's two pages (each alarm drains what is due).
    for (let i = 0; i < 4; i++) await runDurableObjectAlarm(stubOf("org"));
    for (const id of [ACCOUNTS.person, ...others]) {
      const sent = (await sentTo(env.InboxDomain, "i" + String(id))).filter(
        (d) => d.path === "/deliver",
      );
      expect(sent.map((d) => field(d.body, "event"))).toEqual([
        "notice:" + String(ACCOUNTS.org) + ":billing:evt_org",
      ]);
    }
  });
});
