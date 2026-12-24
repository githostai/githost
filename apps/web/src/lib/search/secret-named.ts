/**
 * Whether a search reads like the name of a key or secret ("CLOUDFLARE_API_TOKEN"): capitals with an underscore.
 * Search looks in none of them, and somebody ending one that leaked would take "nothing matched" for an answer
 * (githost#902).
 */
export const secretNamed = (q: string): boolean =>
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(q);
