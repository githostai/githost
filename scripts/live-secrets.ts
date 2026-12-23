// What scripts/live.ts and scripts/live-end.ts print. A walk of a deployed githost holds real credentials: a token,
// a browser's cookie, a one-time sign-in link, the browser's own address, a proxy's password. An error from Playwright
// or fetch quotes the request it was making, headers and all. So an error's own words are never printed (`failure`),
// and everything else that's printed goes through `masked`, whoever wrote it.

const known = new Set<string>();

/** Never print this from here on, as it is, as a URL writes it, or as JSON does. */
export function hide(secret: string | undefined): void {
  // Shorter than this, it would blank out ordinary words.
  if (secret === undefined || secret.length < 6) return;
  known.add(secret);
  known.add(encodeURIComponent(secret));
  known.add(JSON.stringify(secret).slice(1, -1));
}

/** A URL's user and password, and the header a proxy is sent them in. */
export function hideUrl(address: string | undefined): void {
  if (address === undefined || !URL.canParse(address)) return;
  const url = new URL(address);
  if (url.password === "") return;
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  hide(url.password);
  hide(password);
  hide(Buffer.from(`${user}:${password}`).toString("base64"));
}

/** The passwords of the proxies this machine goes through. */
export function hideProxies(): void {
  for (const name of ["http_proxy", "https_proxy", "all_proxy"]) {
    hideUrl(process.env[name]);
    hideUrl(process.env[name.toUpperCase()]);
  }
}

/** Shapes that are always secret, for one nobody named: tokens and Claude's keys, githost's cookie, a sign-in code, a header. */
const SHAPES: [RegExp, string][] = [
  [/\b(?:gh[a-z]_|github_pat_)[\w.-]+/g, "<token>"],
  [/\bsk-ant-[\w-]+/g, "<key>"],
  // As Playwright lists a cookie, printed as JSON or by console.log.
  [/(githost_session["'],\s*["']?value["']?:\s*["'])[^"']+/g, "$1<cookie>"],
  [/(githost_session=)[^;\s"'\\]+/g, "$1<cookie>"],
  [/(\/signin\/(?:session|link)\?code=)[^\s"'&\\]+/g, "$1<code>"],
  [
    /((?:proxy-)?authorization(?:["']?\s*[:=]|["'],)\s*["']?(?:(?:Basic|Bearer|token) )?)[^\s"',]+/gi,
    "$1<hidden>",
  ],
  [/\bwss?:\/\/\S+/g, "<browser>"],
  [/(https?:\/\/)[^\s/@]+@/g, "$1<hidden>@"],
];

export function masked(text: string): string {
  let out = text;
  // The longest first: one secret may be the start of another.
  for (const secret of [...known].sort((a, b) => b.length - a.length))
    out = out.replaceAll(secret, "<hidden>");
  for (const [shape, instead] of SHAPES) out = out.replace(shape, instead);
  return out;
}

/** From here on, all this process prints is masked, a walk's own console.log and Node's warnings included. */
export function maskOutput(): void {
  for (const stream of [process.stdout, process.stderr]) {
    const write: (chunk: string, ...rest: never[]) => boolean =
      stream.write.bind(stream);
    stream.write = (chunk: string | Uint8Array, ...rest: never[]) =>
      write(
        masked(
          typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(),
        ),
        ...rest,
      );
  }
}

/** Error codes from Chrome, Node and undici, such as net::ERR_FAILED, ECONNREFUSED and UND_ERR_SOCKET. */
const CODE = /^[A-Z][A-Z0-9_]{2,40}$/;

/** The lines of `file` an error came through, the innermost first. */
export function linesIn(error: Error, file: string): number[] {
  return (error.stack ?? "")
    .split("\n")
    .filter((l) => /^\s+at /.test(l) && l.includes(file))
    .map((l) => Number(/:(\d+):\d+\)?$/.exec(l)?.[1]))
    .filter((n) => n > 0);
}

/**
 * What went wrong, in words of ours: the kind of error, its code, and the line of `file` it came from. Never its
 * message, which may quote what was sent or what came back.
 */
export function failure(error: unknown, file?: string): string {
  if (!(error instanceof Error)) return "something that isn't an Error";
  const said: string[] = [];
  if (/strict mode violation/.test(error.message))
    said.push("more than one element matched");
  else if (/has been closed/.test(error.message))
    said.push("the page or browser had closed");
  else said.push(/^\w{1,40}$/.test(error.name) ? error.name : "Error");
  const net = /\bnet::(ERR_[A-Z_]+)/.exec(error.message)?.[1];
  if (net !== undefined) said.push(net);
  const { cause } = error;
  for (const e of [error, cause])
    if (typeof e === "object" && e !== null && "code" in e)
      if (typeof e.code === "string" && CODE.test(e.code)) said.push(e.code);
  const line = file === undefined ? undefined : linesIn(error, file)[0];
  if (line !== undefined) said.push(`line ${String(line)}`);
  return said.join(", ");
}
