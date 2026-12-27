// How `node --test` is run here: with a time limit for each test, and ending once its tests have.
//
// Node sets neither. A test that never settles, or a server a failed `before` left open, keeps the
// process up, and Node prints a failure's reason only as the process ends. So a setup that failed in
// a minute held its machine for the whole of the job's 54, which then said nothing of why. With both,
// the run ends, names the test and prints the error.
//
// The limit is for one test or hook, never a file or a `describe`, and generous on purpose: a
// `before` may build the engine from nothing on a busy machine.
//
// A package's own `test` script says the same flags, since a package.json can't import them:
// tests/build/node-test.test.ts holds each to these. The system and rows suites (gate.ts) go without:
// one test of theirs may rightly take many minutes.

/** The flags after `node` for a run of its test files. */
export const NODE_TEST = [
  "--test",
  "--test-timeout=600000",
  "--test-force-exit",
];
