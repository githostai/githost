// The burn-up's days (#637): a day is counted at its end in the reader's zone, the same in every range.
import { describe, expect, it } from "vitest";
import { loggedPoints } from "../src/projects/projects-burnup.ts";

const ZONE = "America/Los_Angeles";
const at = (iso: string): number => Date.parse(iso);

/** Each point's day and open count, of a Project whose items were added at `adds`, all still open. */
function drawn(adds: readonly number[], from: number, to: number, zone = ZONE) {
  const none = { completed: 0, not_planned: 0, closed: 0 };
  return loggedPoints({
    now: { open: adds.length, ...none },
    logFrom: 0,
    states: [],
    from,
    to,
    zone,
    changesAfter: (times) =>
      times.map((t) => ({ open: adds.filter((a) => a > t).length, ...none })),
  }).points.map((p): [string, number] => [
    new Date(p.at).toLocaleString("en-US", {
      timeZone: zone,
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }),
    p.open,
  ]);
}

describe("the burn-up's days", () => {
  it("counts a day once, whether the range ends that day or now", () => {
    // Added on the evening of December 18, later in the day than the chart is opened.
    const adds = [
      at("2026-12-18T10:00:00-08:00"),
      at("2026-12-18T21:00:00-08:00"),
    ];
    const now = at("2026-12-20T17:10:00-08:00");
    const toNow = drawn(adds, now - 3 * 86_400_000, now);
    expect(toNow).toEqual([
      ["Dec 17, 23:59", 0],
      ["Dec 18, 23:59", 2],
      ["Dec 19, 23:59", 2],
      ["Dec 20, 17:10", 2],
    ]);
    const ended = drawn(
      adds,
      at("2026-12-17T12:00:00-08:00"),
      at("2026-12-18T23:59:59.999-08:00"),
    );
    expect(ended).toEqual(toNow.slice(0, 2));
    // Another zone's day ends elsewhere: that evening is already the 19th in UTC.
    expect(drawn(adds, now - 3 * 86_400_000, now, "UTC")[0]).toEqual([
      "Dec 18, 23:59",
      1,
    ]);
  });

  it("ends each day at midnight on both sides of a clock change", () => {
    // Clocks went back on November 1, 2026, and forward on March 8.
    for (const [from, to, days] of [
      [
        "2026-10-30T12:00:00-07:00",
        "2026-11-02T09:00:00-08:00",
        ["Oct 30", "Oct 31", "Nov 1"],
      ],
      [
        "2026-03-06T12:00:00-08:00",
        "2026-03-09T09:00:00-07:00",
        ["Mar 6", "Mar 7", "Mar 8"],
      ],
    ] as const)
      expect(
        drawn([], at(from), at(to))
          .slice(0, -1)
          .map(([d]) => d),
      ).toEqual(days.map((d) => d + ", 23:59"));
  });
});
