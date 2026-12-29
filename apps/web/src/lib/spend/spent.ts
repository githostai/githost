// Money as the pages say it.

/** Dollars and cents, always: "$12.40", rounded down so it never claims more. */
export function dollars(microUsd: number): string {
  const cents = Math.floor(Math.max(0, microUsd) / 10_000);
  return (
    "$" +
    Math.floor(cents / 100).toLocaleString("en-US") +
    "." +
    String(cents % 100).padStart(2, "0")
  );
}
