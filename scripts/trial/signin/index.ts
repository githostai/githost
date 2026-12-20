// A trial githost's sign-in provider (../up.ts): OpenID Connect with one page that asks for a name and the
// passphrase. Whoever has the passphrase can be anyone there, so only a trial may trust it.
// Nothing is stored: an authorization code is its own grant, signed, good for a minute, and bound to
// its client by PKCE. The instance uses each once, since it drops the sign-in it belongs to.
import type { webcrypto } from "node:crypto";

export interface Env {
  readonly ISSUER: string;
  readonly CLIENT_ID: string;
  /** The callbacks it may send people back to, with spaces between. */
  readonly REDIRECTS: string;
  readonly CLIENT_SECRET: string;
  readonly PASSPHRASE: string;
  /** The ID tokens' signing key, an ES256 private JWK. */
  readonly SIGNING_JWK: string;
}
interface Grant {
  readonly redirect: string;
  readonly login: string;
  readonly challenge: string;
  readonly nonce: string;
  readonly exp: number;
}

const text = new TextEncoder();
const b64u = (b: ArrayBuffer | Uint8Array): string =>
  btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const unb64u = (s: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const sha256 = (s: string) => crypto.subtle.digest("SHA-256", text.encode(s));

/** Equal, in a time that says nothing of where they differ. */
async function same(a: string, b: string): Promise<boolean> {
  const [x, y] = [
    new Uint8Array(await sha256(a)),
    new Uint8Array(await sha256(b)),
  ];
  let differ = 0;
  for (const [i, v] of x.entries()) differ |= v ^ (y[i] ?? 0);
  return differ === 0;
}
const hmac = (env: Env) =>
  crypto.subtle.importKey(
    "raw",
    text.encode(`code ${env.CLIENT_SECRET}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

async function seal(env: Env, grant: Grant): Promise<string> {
  const body = b64u(text.encode(JSON.stringify(grant)));
  return `${body}.${b64u(await crypto.subtle.sign("HMAC", await hmac(env), text.encode(body)))}`;
}
async function open(env: Env, code: string): Promise<Grant | undefined> {
  const [body = "", mac = ""] = code.split(".");
  try {
    if (
      !(await crypto.subtle.verify(
        "HMAC",
        await hmac(env),
        unb64u(mac),
        text.encode(body),
      ))
    )
      return undefined;
    const grant = JSON.parse(new TextDecoder().decode(unb64u(body))) as Grant;
    return grant.exp > Date.now() ? grant : undefined;
  } catch {
    return undefined;
  }
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
const page = (q: URLSearchParams, note: string, status: number) =>
  new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign in to the trial githost</title>
<style>body{font:1rem/1.5 system-ui;max-width:22rem;margin:4rem auto;padding:0 1rem}label,input,button{display:block;width:100%;box-sizing:border-box;font:inherit}input,button{padding:.5rem;margin:.25rem 0 1rem}</style>
<main><h1>Sign in</h1><p>This githost is a trial.</p>${note === "" ? "" : `<p role="alert">${esc(note)}</p>`}
<form method="post">${[...q]
      .filter(([k]) => k !== "login" && k !== "passphrase")
      .map(
        ([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`,
      )
      .join("")}
<label for="login">Name</label><input id="login" name="login" required autocomplete="username" value="${esc(q.get("login") ?? "")}">
<label for="passphrase">Passphrase</label><input id="passphrase" name="passphrase" type="password" required autocomplete="current-password">
<button>Sign in</button></form></main></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        "referrer-policy": "no-referrer",
      },
    },
  );

async function authorize(
  env: Env,
  q: URLSearchParams,
  posted: boolean,
): Promise<Response> {
  const challenge = q.get("code_challenge") ?? "";
  const redirect = q.get("redirect_uri") ?? "";
  if (
    q.get("client_id") !== env.CLIENT_ID ||
    !env.REDIRECTS.split(" ").includes(redirect) ||
    q.get("response_type") !== "code" ||
    q.get("code_challenge_method") !== "S256" ||
    challenge === ""
  )
    return new Response("not a sign-in this provider knows", { status: 400 });
  if (!posted) return page(q, "", 200);
  const login = (q.get("login") ?? "").toLowerCase();
  if (!(await same(q.get("passphrase") ?? "", env.PASSPHRASE)))
    return page(q, "That isn't the passphrase.", 403);
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/.test(login))
    return page(q, "A name is lowercase letters, digits and dashes.", 400);
  const back = new URL(redirect);
  back.searchParams.set(
    "code",
    await seal(env, {
      redirect,
      login,
      challenge,
      nonce: q.get("nonce") ?? "",
      exp: Date.now() + 60_000,
    }),
  );
  back.searchParams.set("state", q.get("state") ?? "");
  return new Response(null, {
    status: 302,
    headers: { location: back.toString(), "cache-control": "no-store" },
  });
}

async function token(env: Env, request: Request): Promise<Response> {
  const f = new URLSearchParams(await request.text());
  let id = f.get("client_id") ?? "",
    secret = f.get("client_secret") ?? "";
  const basic = /^Basic (.+)$/.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  if (basic !== undefined)
    [id = "", secret = ""] = atob(basic).split(":").map(decodeURIComponent);
  if (id !== env.CLIENT_ID || !(await same(secret, env.CLIENT_SECRET)))
    return json({ error: "invalid_client" }, 401);
  const grant = await open(env, f.get("code") ?? "");
  if (
    grant === undefined ||
    f.get("redirect_uri") !== grant.redirect ||
    b64u(await sha256(f.get("code_verifier") ?? "")) !== grant.challenge
  )
    return json({ error: "invalid_grant" }, 400);
  const jwk = JSON.parse(env.SIGNING_JWK) as webcrypto.JsonWebKey;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const now = Math.floor(Date.now() / 1000);
  const part = (v: unknown) => b64u(text.encode(JSON.stringify(v)));
  const body = `${part({ alg: "ES256", typ: "JWT", kid: "trial" })}.${part({ iss: env.ISSUER, aud: env.CLIENT_ID, sub: grant.login, iat: now, exp: now + 600, nonce: grant.nonce, email: `${grant.login}@trial.invalid`, email_verified: true, preferred_username: grant.login })}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    text.encode(body),
  );
  return json({
    access_token: crypto.randomUUID(),
    token_type: "Bearer",
    expires_in: 600,
    id_token: `${body}.${b64u(signature)}`,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    switch (`${request.method} ${url.pathname}`) {
      case "GET /.well-known/openid-configuration":
        return json({
          issuer: env.ISSUER,
          authorization_endpoint: `${env.ISSUER}/authorize`,
          token_endpoint: `${env.ISSUER}/token`,
          jwks_uri: `${env.ISSUER}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["ES256"],
          code_challenge_methods_supported: ["S256"],
        });
      case "GET /jwks": {
        const { kty, crv, x, y } = JSON.parse(
          env.SIGNING_JWK,
        ) as webcrypto.JsonWebKey;
        return json({
          keys: [{ kty, crv, x, y, kid: "trial", use: "sig", alg: "ES256" }],
        });
      }
      case "GET /authorize":
        return authorize(env, url.searchParams, false);
      case "POST /authorize":
        return authorize(env, new URLSearchParams(await request.text()), true);
      case "POST /token":
        return token(env, request);
      default:
        return new Response("not found", { status: 404 });
    }
  },
};
