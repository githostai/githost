// Stripe as the workerd suite's billing reaches it (STRIPE_API_BASE is https://stripe.test): the
// pool's outbound service answers here, so tests reach no network. A customer is named for the
// account its idempotency key names (cus_<accountId>); a subscription is sub_<status>_<accountId>,
// on the "team" plan's price, its status what its id says until a test sets another
// (POST https://stripe.test/test/subscriptions/<id> with {status}).

/** Statuses a test set, by subscription id. */
const statuses = new Map<string, string>();

/** Subscriptions asked not to renew. */
const ending = new Set<string>();

/** stripe.test's answer; undefined for any other host. */
async function fakeStripe(request: Request): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.host !== "stripe.test") return undefined;
  const set = /^\/test\/subscriptions\/(sub_[a-z_]+_\d+)$/.exec(url.pathname);
  if (request.method === "POST" && set !== null) {
    const body: unknown = await request.json();
    const status: unknown =
      typeof body === "object" && body !== null
        ? Reflect.get(body, "status")
        : null;
    if (typeof status === "string") statuses.set(String(set[1]), status);
    return new Response(null, { status: 204 });
  }
  if (request.headers.get("Authorization") !== "Bearer sk_test_fixture")
    return Response.json(
      { error: { message: "Invalid API Key provided" } },
      { status: 401 },
    );
  if (request.method === "POST" && url.pathname === "/v1/customers") {
    const key = request.headers.get("Idempotency-Key") ?? "";
    return Response.json({ id: "cus_" + key.replace("githost-customer-", "") });
  }
  if (request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
    const form = new URLSearchParams(await request.text());
    return Response.json({
      id: "cs_test",
      url:
        "https://checkout.stripe.test/" +
        (form.get("customer") ?? "") +
        "/" +
        (form.get("line_items[0][price]") ?? ""),
    });
  }
  if (
    request.method === "POST" &&
    url.pathname === "/v1/billing_portal/sessions"
  ) {
    const form = new URLSearchParams(await request.text());
    return Response.json({
      url: "https://billing.stripe.test/" + (form.get("customer") ?? ""),
    });
  }
  // A customer's, of those a test set: Stripe leaves out the canceled.
  if (request.method === "GET" && url.pathname === "/v1/subscriptions") {
    const of = (url.searchParams.get("customer") ?? "").replace("cus_", "_");
    return Response.json({
      data: [...statuses]
        .filter(([id, status]) => id.endsWith(of) && status !== "canceled")
        .map(([id, status]) => ({ id, status })),
    });
  }
  const sub = /^\/v1\/subscriptions\/sub_([a-z_]+)_(\d+)$/.exec(url.pathname);
  if (sub !== null) {
    const [, named, accountId] = sub;
    const id = "sub_" + String(named) + "_" + String(accountId);
    if (request.method === "DELETE") statuses.set(id, "canceled");
    if (request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      if (form.get("cancel_at_period_end") === "true") ending.add(id);
    }
    return Response.json({
      id,
      customer: "cus_" + String(accountId),
      status: statuses.get(id) ?? named,
      metadata: { githost_account_id: String(accountId) },
      cancel_at_period_end: ending.has(id),
      created: 1_700_000_000,
      items: {
        data: [
          { price: { id: "price_team" }, current_period_end: 1_800_000_000 },
        ],
      },
    });
  }
  return Response.json(
    { error: { message: "No such resource: " + url.pathname } },
    { status: 404 },
  );
}

export { fakeStripe };
