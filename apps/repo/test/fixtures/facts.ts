/** What a new repository's `repo/facts` say beside its times and counts, for a test that's about something else. */
const PLAIN_FACTS = {
  topics: [],
  stored: { bytes: 0, at: 0 },
  archived: false,
  publicStatuses: false,
  hasWiki: true,
  hasIssues: true,
  isTemplate: false,
} as const;

export { PLAIN_FACTS };
