// Cloudflare turns an image into what it runs on its network before a Container can start on it
// (`cf containers images prepare`), and `cf deploy` waits for that halfway through a deploy: an image it
// can't prepare stops the deploy there, some Workers new and the rest as they were. So the deploy asks
// for every image that isn't live yet before it uploads anything, and learns which it can't use.
import { jsonOf, said, type CfResult } from "./cf.ts";

/** An image to have ready: its key, and its reference by digest. */
export interface ToPrepare {
  readonly key: string;
  readonly image: string;
  /** The deploy goes on without it (a devcontainer image, whose agents then start on the standard one). */
  readonly optional: boolean;
}

/** What came of one: undefined when it's ready, or what Cloudflare last said of it. */
export interface Prepared {
  readonly key: string;
  readonly optional: boolean;
  readonly problem: string | undefined;
}

/** How long an image may take. Those that worked took a minute or two; the ones that failed never came round (#724). */
export const PREPARE_MS = 10 * 60_000;
/** How long between two askings. */
const ASK_MS = 20_000;

interface Preparation {
  readonly status?: string | undefined;
  readonly reason?: string | undefined;
}

/**
 * Ask for each image's preparation until it's ready or `limitMs` has gone by. Asking starts it, and asking
 * again after an error tries it again, so an error isn't the end of it until the time is up.
 */
export async function prepareImages(
  images: readonly ToPrepare[],
  on: {
    run: (args: string[]) => Promise<CfResult>;
    now: () => number;
    wait: (ms: number) => Promise<void>;
    limitMs?: number | undefined;
  },
): Promise<Prepared[]> {
  const until = on.now() + (on.limitMs ?? PREPARE_MS);
  return Promise.all(
    images.map(async ({ key, image, optional }) => {
      for (;;) {
        const args = ["containers", "images", "prepare", "--image", image];
        const r = await on.run(args);
        let problem: string;
        if (r.code === 0) {
          const p = jsonOf<Preparation>(r, `cf ${args.join(" ")}`);
          if (p.status === "ready")
            return { key, optional, problem: undefined };
          problem = `${p.status ?? "no status"}${p.reason !== undefined && p.reason !== "" ? `: ${p.reason}` : ""}`;
        } else problem = said(r);
        if (on.now() + ASK_MS > until) return { key, optional, problem };
        await on.wait(ASK_MS);
      }
    }),
  );
}
