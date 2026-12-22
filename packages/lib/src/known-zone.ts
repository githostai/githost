// Whether text names a time zone: what a browser says of its own, read by the page it opens and by the account that
// keeps it.

/** `zone` when it's a zone this runtime knows (an IANA name, "UTC"), else undefined. */
export function knownZone(zone: string | undefined): string | undefined {
  if (zone === undefined || zone === "" || zone.length > 64) return undefined;
  if (!/^[A-Za-z0-9_+\-/]+$/.test(zone)) return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
    }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}
