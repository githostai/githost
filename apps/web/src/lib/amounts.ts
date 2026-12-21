// Amounts of dollars as forms take and name them, on the server and in a form's own script.

/** Dollars as the form reads them: "20", "$12.50". NaN for anything else. */
export function dollars(raw: string): number {
  const t = raw.trim().replace(/^\$/, "");
  return /^\d+(\.\d{1,2})?$/.test(t) ? Number(t) : Number.NaN;
}

/** The amount, as the button names it. */
export const amountWords = (n: number): string =>
  Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
