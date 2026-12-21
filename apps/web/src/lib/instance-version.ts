// Which version this githost runs and any newer one, for a site administrator: auth's reads
// (apps/auth/src/release), and what the Version page and Home say of them (githost/githost#664). Who may is
// auth's word each time; the page's `me.admin` only decides whether it's asked.
import * as ServiceClient from "@githost/auth/service-client";
import type * as Service from "@githost/auth/service";
import type { Services } from "./services/request";

/** How long reads may fail before the page says so: one bad night says nothing. */
export const STALE_MS = 3 * 86_400_000;
export const UPGRADING = "/docs/selfhost/upgrading";
export const CHANGELOG =
  "https://githost.ai/githost/githost/blob/main/CHANGELOG.md";

const access = async (s: Services) => ({
  AuthService: (await s.env()).AuthService,
  token: await s.claim("auth", "admin"),
});

export async function readVersion(
  s: Services,
): Promise<Service.InstanceVersion> {
  s.budget.spend("auth instance version");
  return await ServiceClient.getVersion(await access(s));
}

export async function setReading(s: Services, reading: boolean): Promise<void> {
  s.budget.spend("auth version reading");
  await ServiceClient.setVersionReading(await access(s), { reading });
}

/** The releases it doesn't have: those that fix a fault it has first, each part newest first. */
export function newerInOrder(
  v: Service.InstanceVersion,
): readonly Service.NewerRelease[] {
  return [
    ...v.newer.filter((r) => r.urgent),
    ...v.newer.filter((r) => !r.urgent),
  ];
}

/**
 * What's known of newer ones: `off` when it doesn't look, `waiting` before its first read, `stale` when none
 * has worked for STALE_MS, else `heard`. Only `heard` may say there's nothing newer.
 */
export function heardState(
  v: Service.InstanceVersion,
  now: number,
): "off" | "waiting" | "stale" | "heard" {
  if (!v.reading) return "off";
  if (v.heardAt === null)
    return v.deployedAt !== null && now - v.deployedAt > STALE_MS + 86_400_000
      ? "stale"
      : "waiting";
  return now - v.heardAt > STALE_MS ? "stale" : "heard";
}
