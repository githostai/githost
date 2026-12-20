// Claims a trial's administrator as a person would (docs/selfhost/signin.md): the claim's code, the trial's
// own sign-in provider (./signin) with its passphrase, a login, and a token from the session.

/** How long a new hostname may take to have its certificate at every edge it's asked at. */
const CERTIFICATE_MS = 15 * 60_000;

/** `fetch`, asked again while there's no connection to make: for minutes, some edges refuse a new hostname's. */
async function reach(url: URL, init: RequestInit): Promise<Response> {
  for (const until = Date.now() + CERTIFICATE_MS; ;)
    try {
      return await fetch(url, init);
    } catch (e) {
      if (Date.now() >= until) throw e;
      await new Promise((done) => setTimeout(done, 5000));
    }
}

/** `login`, the administrator of `host` from now on: a full token, and the session it came from. */
export async function claim(
  host: string,
  code: string,
  login: string,
  passphrase: string,
): Promise<{ readonly token: string; readonly session: string }> {
  const base = `https://${host}`;
  const cookies = new Map<string, string>();
  /** One step of the sign-in: where it redirects to. Anything but a redirect is a failure. */
  const go = async (
    method: string,
    to: string,
    form?: Record<string, string>,
  ): Promise<string> => {
    const url = new URL(to, base);
    const own = url.origin === base;
    const r = await reach(url, {
      method,
      redirect: "manual",
      body: form === undefined ? null : new URLSearchParams(form),
      headers: {
        ...(own && cookies.size > 0
          ? { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") }
          : {}),
        ...(form !== undefined ? { origin: url.origin } : {}),
      },
    });
    if (own)
      for (const set of r.headers.getSetCookie()) {
        const [pair = ""] = set.split(";");
        const eq = pair.indexOf("=");
        if (eq > 0) cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
    const next = r.headers.get("location");
    if (next === null)
      throw new Error(
        `claim: ${method} ${url.origin}${url.pathname}: ${r.status} ${(await r.text()).slice(0, 300)}`,
      );
    return next;
  };

  const provider = new URL(
    await go("POST", "/signin/oidc", { intent: "claim", code }),
  );
  const callback = await go("POST", `${provider.origin}${provider.pathname}`, {
    ...Object.fromEntries(provider.searchParams),
    login,
    passphrase,
  });
  await go("GET", callback);
  await go("POST", "/signin/join", { login });
  const claimed = new URL(await go("POST", "/signin/claim", {}), base);
  if (claimed.searchParams.get("claimed") !== "1")
    throw new Error(`claim: it ended at ${claimed.pathname}`);
  // `__Host-githost_session` over https.
  const session = [...cookies].find(([k]) =>
    k.endsWith("githost_session"),
  )?.[1];
  if (session === undefined) throw new Error("claim: no session cookie");
  const r = await fetch(
    `https://api.${host}/api/v3/admin/users/${login}/authorizations`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${session}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scopes: ["repo"], note: "the trial's operator" }),
    },
  );
  const text = await r.text();
  if (r.status !== 201)
    throw new Error(
      `claim: ${login}'s token: ${r.status} ${text.slice(0, 300)}`,
    );
  return { token: (JSON.parse(text) as { token: string }).token, session };
}
