// The stored aspect: what a repository keeps that counts toward its payer's storage, as one total in
// the repository's own row (repo.stored_bytes). Whatever adds or removes bytes changes the total in
// the same transaction, and the payer's Tenant is told the total, never a change: with the
// repository's facts, with whatever settles a reservation, or by stored/settle.

/** The repository's stored bytes, and when they last changed: a payer ignores one older than it has. */
interface StoredVal {
  readonly bytes: number;
  readonly at: number;
}

export type { StoredVal as Val };
