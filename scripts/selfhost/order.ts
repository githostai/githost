// The order a deploy uploads the Workers in, and what goes up twice on a fresh instance.
//
// Cloudflare refuses a binding to a Worker that doesn't exist ([10143]), so each Worker goes up after every
// Worker it binds: the graph's edges, leaves first. Two edges run against that order (config/workers.ts
// Edge.against): hooks binds api, which binds repo, which binds hooks; and repo binds auth, which binds repo.
// Where all are live, the order leaves those edges out, and hooks and repo go up before api and auth. On a fresh
// instance api and auth don't exist yet, so hooks and repo each go up in their place without that edge, and
// again with it once what it binds is up (`uploads`).
import {
  orderedEdges,
  DEPLOYED,
  type Role,
  type WorkerSpec,
} from "../../config/workers.ts";

/** The environment variable that builds a Worker without its edges against the order (worker-config.ts). */
export const WITHOUT_AGAINST_ENV = "GITHOST_WITHOUT_AGAINST";

/** Every Worker, each after the Workers it binds but by an edge against the order. */
export function deployOrder(workers: readonly WorkerSpec[] = DEPLOYED): Role[] {
  const order: Role[] = [];
  const visit = (role: Role, path: readonly Role[]) => {
    if (order.includes(role)) return;
    if (path.includes(role))
      throw new Error(`binding cycle: ${[...path, role].join(" → ")}`);
    const spec = workers.find((w) => w.role === role);
    if (spec === undefined) throw new Error(`no Worker ${role}`);
    for (const e of orderedEdges(spec, "production"))
      visit(e.to, [...path, role]);
    order.push(role);
  };
  for (const w of workers) visit(w.role, []);
  return order;
}

/** The edges against the order: `role` binds `to`, which deploys after it on a fresh instance. */
export function against(
  workers: readonly WorkerSpec[] = DEPLOYED,
): { role: Role; to: Role }[] {
  return workers.flatMap((w) =>
    w.binds
      .filter(
        (e) =>
          e.against === true &&
          (e.mode === undefined || e.mode === "production"),
      )
      .map((e) => ({ role: w.role, to: e.to })),
  );
}

/** One upload of a deploy: `without` its Worker's edges against the order, or whole. */
export interface Upload {
  readonly role: Role;
  readonly without: boolean;
}

/**
 * `order` as uploads. A Worker whose edge against the order binds one that isn't live goes up in its place without
 * its edges, and whole right after what it binds. `isLive` is by role.
 */
export function uploads(
  order: readonly Role[],
  isLive: (role: Role) => boolean,
  workers: readonly WorkerSpec[] = DEPLOYED,
): Upload[] {
  const waiting = against(workers).filter(
    ({ role, to }) => order.includes(role) && !isLive(to),
  );
  const out: Upload[] = [];
  for (const role of order) {
    out.push({ role, without: waiting.some((w) => w.role === role) });
    for (const w of waiting)
      if (w.to === role) out.push({ role: w.role, without: false });
  }
  return out;
}
