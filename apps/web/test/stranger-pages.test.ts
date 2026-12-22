// Strangers' repository pages on Workers Caching (src/lib/stranger-pages.ts): a page from
// the cache-enabled entrypoint is shown only when repo's beacon says public, and a cached render is kept only
// when it's a 200 page with no cookie. The middleware calls these for clean signed-out GETs only;
// tests/web/run.ts checks that end to end.
import { deepStrictEqual, rejects, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import {
  STRANGER_TTL_S,
  beaconSays,
  keptControl,
  pagesEntrypoint,
  repositoryOf,
  viaPages,
  type StrangerPorts,
} from "../src/lib/stranger-pages.ts";

/** Ports that record what was asked and spent; the beacon answers `shown`. */
function ports(shown: boolean | Error): StrangerPorts & {
  readonly asked: string[];
  readonly spent: string[];
  readonly forwarded: string[];
} {
  const asked: string[] = [];
  const spent: string[] = [];
  const forwarded: string[] = [];
  return {
    asked,
    spent,
    forwarded,
    beacon: (owner, name) => {
      asked.push(`${owner}/${name}`);
      return shown instanceof Error
        ? Promise.reject(shown)
        : Promise.resolve(shown);
    },
    pages: (url) => {
      forwarded.push(url);
      return Promise.resolve(new Response("kept page"));
    },
    spend: (what) => {
      spent.push(what);
    },
  };
}

const AT = "https://githost.example/acme/x";

void describe("strangers' pages", () => {
  void it("reads a repository page's owner and name, and nothing else's", () => {
    deepStrictEqual(repositoryOf("/acme/tools"), {
      owner: "acme",
      name: "tools",
    });
    deepStrictEqual(repositoryOf("/acme/tools/tree/main/src"), {
      owner: "acme",
      name: "tools",
    });
    strictEqual(repositoryOf("/acme"), null);
    strictEqual(repositoryOf("/"), null);
  });

  void it("forwards a public repository's page with the page's URL alone", async () => {
    const p = ports(true);
    const url = "https://githost.example/acme/tools/tree/main?x=1";
    const res = await viaPages("/acme/tools/tree/main", url, p);
    strictEqual(await res?.text(), "kept page");
    deepStrictEqual(p.asked, ["acme/tools"]);
    deepStrictEqual(p.forwarded, [url]);
    deepStrictEqual(p.spent, ["beacon", "pages"]);
  });

  void it("asks for the page beside the beacon, and shows it only once the beacon says public", async () => {
    const p = ports(true);
    const beacon = Promise.withResolvers<boolean>();
    let shown = false;
    const res = viaPages("/acme/tools", "https://githost.example/acme/tools", {
      ...p,
      beacon: () => beacon.promise,
    }).then((r) => {
      shown = true;
      return r;
    });
    await new Promise((done) => setTimeout(done, 5));
    deepStrictEqual([p.forwarded.length, shown], [1, false]);
    beacon.resolve(true);
    strictEqual(await (await res)?.text(), "kept page");
  });

  void it("renders here when the beacon doesn't say public, or fails: the page made beside it is dropped", async () => {
    for (const shown of [false, new Error("repo down")]) {
      const p = ports(shown);
      strictEqual(await viaPages("/acme/x", AT, p), null);
      deepStrictEqual(p.spent, ["beacon", "pages"]);
    }
    const p = ports(true);
    strictEqual(
      await viaPages("/acme", "https://githost.example/acme", p),
      null,
    );
    deepStrictEqual(p.spent, []);
  });

  void it("passes an answer that isn't kept on as soon as it's there, whatever the beacon says", async () => {
    const never = Promise.withResolvers<boolean>().promise;
    const none = (): Promise<Response> =>
      Promise.resolve(new Response("nothing here", { status: 404 }));
    for (const beacon of [
      never,
      Promise.resolve(false),
      Promise.resolve(true),
    ]) {
      const res = await viaPages("/acme/x", AT, {
        ...ports(false),
        beacon: () => beacon,
        pages: none,
      });
      deepStrictEqual([res?.status, await res?.text()], [404, "nothing here"]);
      for (const status of [200, 303, 401, 405]) {
        const sent = await viaPages("/acme/x", AT, {
          ...ports(false),
          beacon: () => beacon,
          pages: () =>
            Promise.resolve(
              new Response(null, {
                status,
                headers: { "cache-control": "private, no-store" },
              }),
            ),
        });
        strictEqual(sent?.status, status);
      }
    }
  });

  void it("waits for the page's 404 when the beacon says it isn't public, and not when it has no answer", async () => {
    const page = Promise.withResolvers<Response>();
    let done = false;
    const res = viaPages("/acme/x", AT, {
      ...ports(false),
      pages: () => page.promise,
    }).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 5));
    strictEqual(done, false);
    page.resolve(new Response(null, { status: 404 }));
    strictEqual((await res)?.status, 404);
    const making = {
      pages: () => Promise.withResolvers<Response>().promise,
    };
    strictEqual(
      await viaPages("/acme/x", AT, { ...ports(new Error("down")), ...making }),
      null,
    );
  });

  void it("holds a page that may be a kept copy, and one that failed, until the beacon answers", async () => {
    const kept = { headers: { "cache-control": "public, max-age=5" } };
    for (const res of [
      new Response("page", kept),
      new Response("page"),
      new Response("broken", { status: 500 }),
    ])
      strictEqual(
        await viaPages("/acme/x", AT, {
          ...ports(false),
          pages: () => Promise.resolve(res),
        }),
        null,
      );
  });

  void it("fails with the page only when it was to be shown", async () => {
    const failing = (shown: boolean): StrangerPorts => ({
      ...ports(shown),
      pages: () => Promise.reject(new Error("no page")),
    });
    strictEqual(await viaPages("/acme/x", AT, failing(false)), null);
    await rejects(viaPages("/acme/x", AT, failing(true)), /no page/);
  });

  void it("renders a web page's frame here: a forward couldn't say it's asked for as a frame", async () => {
    const p = ports(true);
    strictEqual(
      await viaPages(
        "/acme/tools/frame",
        "https://githost.example/acme/tools/frame?path=index.html",
        p,
      ),
      null,
    );
    deepStrictEqual(p.spent, []);
    // A folder or a branch of that name is a page like any other.
    const tree = "/acme/tools/tree/main/frame";
    await viaPages(tree, `https://githost.example${tree}`, p);
    deepStrictEqual(p.forwarded, [`https://githost.example${tree}`]);
  });

  void it("reads the beacon as public only when it says exactly that", async () => {
    const answer = (ok: boolean, body: unknown) => ({
      ok,
      json: () => Promise.resolve(body),
    });
    strictEqual(
      await beaconSays(answer(true, { public: true, repoId: 1 })),
      true,
    );
    strictEqual(await beaconSays(answer(true, { public: false })), false);
    strictEqual(await beaconSays(answer(true, { public: "yes" })), false);
    strictEqual(await beaconSays(answer(true, null)), false);
    strictEqual(await beaconSays(answer(false, { public: true })), undefined);
  });

  void it("keeps a cached render only when it's a 200 page that sets no cookie", () => {
    const html = { "content-type": "text/html; charset=utf-8" };
    strictEqual(
      keptControl(new Response("", { headers: html })),
      `public, max-age=${String(STRANGER_TTL_S)}`,
    );
    for (const res of [
      new Response("", { status: 404, headers: html }),
      new Response("", { status: 303, headers: { ...html, location: "/" } }),
      new Response("", { headers: { ...html, "set-cookie": "a=1" } }),
      new Response("{}", { headers: { "content-type": "application/json" } }),
    ])
      strictEqual(keptControl(res), "private, no-store");
    // A page that isn't to be kept says so itself.
    const said = "private, no-store, no-transform";
    strictEqual(
      keptControl(
        new Response("", { headers: { ...html, "cache-control": said } }),
      ),
      said,
    );
  });

  void it("finds the cached entrypoint in the Worker's exports, or none", async () => {
    const seen: string[] = [];
    const stub = {
      fetch: (r: Request) => {
        seen.push(r.url);
        return Promise.resolve(new Response("rendered"));
      },
    };
    const found = pagesEntrypoint({ Pages: stub });
    strictEqual(
      await (await found?.fetch(new Request("https://h.example/a/b")))?.text(),
      "rendered",
    );
    deepStrictEqual(seen, ["https://h.example/a/b"]);
    strictEqual(pagesEntrypoint({}), null);
    // A redirect comes back as it is: followed here, the sign-in page would show at the page asked for.
    let redirect = "";
    const asks = pagesEntrypoint({
      Pages: {
        fetch: (r: Request) => {
          redirect = r.redirect;
          return Promise.resolve(new Response(null, { status: 303 }));
        },
      },
    });
    const sent = await asks?.fetch(new Request("https://githost.example/a/b"));
    deepStrictEqual([redirect, sent?.status], ["manual", 303]);
    strictEqual(pagesEntrypoint(undefined), null);
  });
});
