// Calendar days in a time zone: which day a moment falls on, and the moment a day's clock shows a
// time. The page that asks for days and the object that counts them both use this, so they agree
// where a day ends.

export interface ZoneDays {
  /** The day `ms` falls on, as a date field holds it ("2026-12-20"). */
  readonly dayOf: (ms: number) => string;
  /**
   * The moment `time` ("12:00:00.000") comes on `day` ("2026-12-20"); undefined when that's no day.
   * A time the clocks skip reads as the one an hour on.
   */
  readonly momentOn: (day: string, time: string) => number | undefined;
}

/** `zone`'s days: an IANA name this runtime knows, or it throws a RangeError. */
export function zoneDays(zone: string): ZoneDays {
  const days = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  /** What the zone's clocks are ahead of UTC at `ms`. */
  const ahead = (ms: number): number => {
    const p = new Map(
      clock.formatToParts(ms).map((x) => [x.type, Number(x.value)]),
    );
    const at = (k: Intl.DateTimeFormatPartTypes): number => p.get(k) ?? 0;
    const shown = Date.UTC(
      at("year"),
      at("month") - 1,
      at("day"),
      at("hour"),
      at("minute"),
      at("second"),
    );
    return shown - Math.floor(ms / 1000) * 1000;
  };
  return {
    dayOf: (ms) => days.format(ms),
    momentOn: (day, time) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
      const wall = Date.parse(`${day}T${time}Z`);
      if (
        Number.isNaN(wall) ||
        new Date(wall).toISOString().slice(0, 10) !== day
      )
        return undefined;
      // The offset is asked at the guess, then at where that lands: right on either side of a change.
      return wall - ahead(wall - ahead(wall));
    },
  };
}
