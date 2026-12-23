---
title: Your plan, and paying for it
description: What your plan includes and what happens near and past it; upgrading, and what the page says while Stripe confirms; a payment that fails, and a plan that ends.
order: 104
---

# Your plan, and paying for it

On a githost with plans, **Settings → Billing** shows what your plan includes and what's used this month: CI
minutes, storage, and, where the plan limits them, repositories and agents. An organization's owners find
the same under the organization's **Settings → Billing and plans**. A plan doesn't pay for your agents'
Claude usage: each agent spends from its own [budget](agents.md).

The plans to buy, and Manage billing, show only where the githost's operator sells plans through Stripe.
Paying is done signed in on the web. A token or an agent can't start it.

## Near and past what it includes

Past 80% and 100% of the CI minutes or storage a plan includes, githost says so on the Billing page, in your
notifications and on every push. A little beyond what's included (110%, unless the operator set another
margin), it refuses what would cost more:

- **CI minutes:** no workflow job starts on githost's machines, and no agent or codespace starts on githost's machines until the month
  turns or you change plan. Agents then carry on by themselves, and a codespace waits asleep, with its files,
  for you to start it. What's already running goes on.
- **Storage:** pushes and uploads are refused.

Clones, fetches, the API and the pages keep working, and nothing is ever deleted. Each refusal says what's
over and what to do. Once there's room again, because you freed some, changed plan or a new month began, the
notification says how it stands now, and leaves [Ready for you](notifications.md) by itself.

**Repositories and agents** are counted exactly. When the plan's number is reached, the row says no more can
be made, and making one is refused until you delete a repository or retire an agent, or change plan. A plan
that includes none says so.

## Upgrading

**Upgrade to …** takes you to Stripe to pay, with the price shown beside the button first. Stripe sends
you back to the Billing page. Until Stripe confirms the payment, usually within a few seconds, the page
offers nothing else to buy and looks again by itself. Then it says the new plan is in force.

Once you pay for a plan, **Manage billing** opens Stripe, where you change the card or the plan, see
invoices, or cancel.

## When a payment fails

The plan keeps working while Stripe tries the card again. The Billing page says so at the top, with
**Update card**, and you get a notification. A payment that goes through ends it, and nothing else changes.

If Stripe gives up, the account goes back to the free plan, and the Billing page says the plan ended after a
payment failed. Nothing is deleted. What's over the free plan's limits stays, and adding more is refused
until there's room or you upgrade again.

## When a plan ends

Canceled in Stripe, a plan stays until the end of the period you've paid for, and the Billing page says the
date. Until then, **Keep the plan** is where you keep it. After it, the account is on the free plan, with
nothing deleted, as above.

**When you delete an organization,** its plan isn't renewed, so you don't pay for another period. Restored before the end of
the period you've paid for, the organization has its plan until then. Restored later, it's on the free plan, and
an owner can choose one again on its Billing page. If its last payment had failed, the plan is canceled at once and
Stripe stops trying the card.

For the limits that hold whatever the plan, see [Limits](limits.md). The API's side is
[Billing](../api/billing.md).
