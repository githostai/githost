// githost served for the upgrade test (run.ts): this code on a state directory, claimed by its first
// administrator, with plans on.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { servePort } from "../port.ts";
import { claimFirstAdminSession, claimIdp } from "../signin/claim.ts";
import { PEOPLE } from "./seed.ts";

/** The login each instance's first administrator claims (docs/selfhost/signin.md). */
const ROOT = "root";

export const since = (t0: number): string =>
  `${((performance.now() - t0) / 1000).toFixed(1)}s`;

function killGroup(c: ChildProcess, sig: NodeJS.Signals): void {
  if (c.pid === undefined) return;
  try {
    process.kill(-c.pid, sig);
  } catch {
    // gone already
  }
}

/**
 * Done once `port` can be listened on again. A serve's exit isn't yet its workerd's, which holds the port, and
 * the state's files, for a moment longer; the next version is served on both.
 */
export async function letGo(port: number, within = 30_000): Promise<void> {
  const t0 = performance.now();
  for (;;) {
    const free = await new Promise<boolean>((resolve, reject) => {
      const srv = createServer();
      srv.once("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "EADDRINUSE") resolve(false);
        else reject(e);
      });
      srv.listen(port, "127.0.0.1", () => {
        srv.close(() => {
          resolve(true);
        });
      });
    });
    if (free) return;
    if (performance.now() - t0 > within)
      throw new Error(
        `port ${String(port)} is still held ${since(t0)} after its serve ended`,
      );
    await sleep(50);
  }
}

/** A served instance: where, its first administrator's token, and how to stop it. */
export interface Served {
  readonly base: string;
  readonly admin: string;
  /** The administrator's signed-in session. */
  readonly adminSession: string;
  /** Its ACCEPTANCE_TOKEN, for /acceptance/*; "" for one that doesn't serve the interface. */
  readonly acceptance: string;
  readonly stop: () => Promise<void>;
}

/** Both instances' plans: one besides the default, so an assignment is a choice. */
const PLANS = {
  default: "free",
  plans: { free: { label: "Free" }, team: { label: "Team" } },
};

/** What serves instances with their logs in `work`, and stops every one still up. */
/** The last lines of a serve's log, so a failure on a machine whose files are gone says why. */
function tail(path: string): string {
  return existsSync(path)
    ? readFileSync(path, "utf8").trimEnd().split("\n").slice(-40).join("\n")
    : "(no log)";
}

export function instances({
  work,
  root,
  log,
  acceptance,
}: {
  readonly work: string;
  readonly root: string;
  readonly log: (s: string) => void;
  readonly acceptance: string;
}) {
  const serves = new Set<ChildProcess>();

  /**
   * Serve this code on `state` and claim it: once it prints "ready", ROOT signs in through a mock
   * IdP with the setup's claim code and takes a full token, as an operator does.
   * `served: false` is one without the acceptance interface, as nearly every self-hosted instance is.
   * `again` is what served this state before (tests/upgrade/run.ts): at the same address, with the
   * administrator it has.
   */
  async function serve(
    state: string,
    label: string,
    {
      served = true,
      again,
    }: {
      readonly served?: boolean;
      readonly again?: Pick<Served, "base" | "admin" | "adminSession">;
    } = {},
  ): Promise<Served> {
    const token = served ? acceptance : "";
    // The older version's own `stop` may not wait for this.
    if (again !== undefined) await letGo(Number(new URL(again.base).port));
    const port = await servePort(
      again === undefined ? undefined : new URL(again.base).port,
    );
    const base = `http://127.0.0.1:${String(port)}`;
    const code = randomBytes(32).toString("base64url");
    const idp = await claimIdp(base, [ROOT, ...PEOPLE]);
    const logPath = join(work, `serve-${label}.log`);
    const child = spawn(
      process.execPath,
      [join(root, "scripts/serve-system.ts")],
      {
        cwd: root,
        env: {
          ...process.env,
          PORT: String(port),
          ACCEPTANCE_TOKEN: token,
          GITHOST_STATE_DIR: state,
          ADMIN_CLAIM: code,
          // Plans on, with no limits: an administrator's assignment is in the backup and comes back
          // (round-trip.ts seedRestoreCases), as on an instance that has them.
          GITHOST_PLANS: JSON.stringify(PLANS),
          ...idp.env,
        },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    serves.add(child);
    const t0 = performance.now();
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => {
        fail(new Error(`${label}: no "ready" in 15 min (log ${logPath})`));
      }, 15 * 60_000);
      for (const s of [child.stdout, child.stderr])
        createInterface({ input: s }).on("line", (l) => {
          appendFileSync(logPath, l + "\n");
          if (s === child.stdout && l.includes("ready")) {
            clearTimeout(timer);
            ok();
          }
        });
      child.on("exit", (code, sig) => {
        clearTimeout(timer);
        fail(
          new Error(
            `${label}: serve exited (${String(sig ?? code)}) before ready; log ${logPath}, ending:\n${tail(logPath)}`,
          ),
        );
      });
    });
    log(`${label}: serving on ${String(port)} after ${since(t0)}`);
    const { token: admin, session: adminSession } =
      again === undefined
        ? await claimFirstAdminSession(base, code, ROOT)
        : { token: again.admin, session: again.adminSession };
    const stop = async (): Promise<void> => {
      await new Promise<void>((done) => {
        void idp.close();
        serves.delete(child);
        if (child.exitCode !== null || child.signalCode !== null) {
          done();
          return;
        }
        child.removeAllListeners("exit");
        const t = setTimeout(() => {
          killGroup(child, "SIGKILL");
          done();
        }, 30_000);
        child.once("exit", () => {
          clearTimeout(t);
          done();
        });
        killGroup(child, "SIGTERM");
      });
      await letGo(port);
    };
    return { base, admin, adminSession, acceptance: token, stop };
  }

  async function cleanup(): Promise<void> {
    await Promise.all(
      [...serves].map(
        (c) =>
          new Promise<void>((done) => {
            c.once("exit", () => {
              done();
            });
            killGroup(c, "SIGTERM");
            setTimeout(done, 30_000);
          }),
      ),
    );
  }

  return { serve, cleanup };
}
