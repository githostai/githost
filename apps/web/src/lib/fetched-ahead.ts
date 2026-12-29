// A page whose opening is itself told to the reader's Inbox (a notification is read, a visit begins) isn't given to a
// browser that fetches it before anybody has opened it. The answer is an error, which the browser throws away, and it asks
// again, in the ordinary way, once they arrive. So opening one needs no script to count, and what's shown is as of then.
// Pages that only read are theirs to fetch ahead, and one that a script reports once it's in view (Opened.astro) is too.

/** Whether the browser asks before anybody has opened the page: `prefetch`, or `prefetch;prerender` where it draws it too. */
export const isAhead = (request: Request): boolean =>
  /^\s*prefetch\b/i.test(request.headers.get("sec-purpose") ?? "");

/** The answer to a page fetched ahead that isn't to be, before anything is read or written; undefined where somebody opened it. */
export const notAhead = (request: Request): Response | undefined =>
  isAhead(request)
    ? new Response("Not before it's opened.", {
        status: 403,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          vary: "Sec-Purpose",
        },
      })
    : undefined;
