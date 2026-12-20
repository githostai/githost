// Stands where each quiet Worker's entry goes, so the config beside it type-checks: ../quiet.ts writes the
// Worker's own in its place, from packages/lib/src/quiet.ts.
export default {
  fetch: (): Response => new Response(null, { status: 503 }),
};
