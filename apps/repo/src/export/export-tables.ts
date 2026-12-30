// Every RepoDomain table, classified for export: exported, with
// the columns that hold ids another instance doesn't share, or left out with why. export.test.ts holds
// that every table the migrations make is in one, so none is left out by accident; an export
// that finds another says so in its manifest, and marks or leaves out its rows (export-sql.ts snapshot). The `?` comments are
// the doubts the restore settles (plat-d1, 2026-12-15).
import type { IdKind } from "./export.ts";

/** Tables an export carries, and the columns in each that hold ids another instance doesn't share. */
const EXPORTED: Readonly<Record<string, Readonly<Record<string, IdKind>>>> = {
  // The repository's row. repo_id, owner_id and tenant_id are the target's: restore keeps the row the
  // target's create made and takes only the content (description, homepage, default branch, settings).
  // The restore stands alone, so parent_id is null on the target.
  repo: {
    repo_id: "repo",
    owner_id: "account",
    tenant_id: "account", // the payer, an account id
    parent_id: "repo",
  },
  // Whom it has moved from: its workflows may still name them.
  repo_past_owners: { owner_id: "account" },

  // Who did each thing the rows below point at, and with what access (acts.ts).
  acts: { account_id: "account", owner_id: "account", role_from: "account" },

  // Refs: the refs, their attributed log, kept tips (undo), and each commit's provenance.
  refs: {},
  ref_log: { agent_id: "account", agent_owner_id: "account" },
  kept_tips: {},
  kept_removals: { account_id: "account", owner_id: "account" },
  commit_pushes: { agent_id: "account", owner_id: "account" },

  // Events: the repository's own log, read by GET /events. Its last 90 days in rows; older ones are in
  // R2 segments, indexed in event_segments, whose objects travel under `{key}/events/` and are
  // rewritten for the target's ids as they're restored (restore-segment.ts). What a row has yet to send is left out
  // (EMPTIED). Restored rows are inserted directly, not through recordEvent, so replication, notify and CI
  // don't see them and nothing is delivered again.
  // ? Its seqs are kept, but the target's create already appended its own repo.created at seq 1, so
  //   "restore with the primary key" clashes here. The commit must drop the target's own rows (as main
  //   replaced the table) or renumber, and the Tenant's stream must not see seqs go backwards.
  repo_events: {
    actor_id: "account",
    actor_owner_id: "account",
    subject_id: "repo", // ? only where subject_kind = 'repo' (else a number, ref, sha or local id)
  },

  // The log past its window: its index.
  event_segments: {},
  // Who those segments name.
  event_segment_people: { account_id: "account" },

  // Issues: one number sequence for issues and pulls, the issues and their labels,
  // milestones, assignees, mentions, comments, reactions, timeline and prior versions.
  issue_numbers: {},
  issues: {
    author_id: "account",
    author_owner_id: "account",
    closed_by_id: "account",
    closed_by_owner_id: "account",
    edited_by: "account",
    // type_id is the owner org's issue type's number, kept as it is.
  },
  labels: {},
  issue_labels: {},
  issue_dependencies: {},
  // One end of a sub-issue link to another repository (issues-subs.ts): its id is that repository's,
  // which a target instance doesn't share. ? Restored, the end names nothing there, and no reader shows
  // a link its two ends don't agree on.
  issue_parents_elsewhere: { repo_id: "repo" },
  sub_issues_elsewhere: { repo_id: "repo" },
  // One end of a dependency with another repository's issue (issues-deps-away.ts), likewise; it counts
  // in its issue's Blocked until a close or reopen there, or a drop, would tell it otherwise.
  issue_dependencies_elsewhere: { repo_id: "repo" },
  milestones: { creator_id: "account", creator_owner_id: "account" },
  issue_assignees: { account_id: "account", assigned_by: "account" },
  issue_mentions: { account_id: "account" },
  issue_asks: { account_id: "account", asker_id: "account" },
  issue_subscriptions: { account_id: "account" },
  // ? heard_in is a session of this instance's: kept as words, as a status's session is.
  mention_heard: { account_id: "account" },
  issue_comments: {
    author_id: "account",
    author_owner_id: "account",
    deleted_by: "account",
    pinned_by: "account",
    edited_by: "account",
  },
  reactions: { account_id: "account" },
  issue_events: { actor_id: "account", actor_owner_id: "account" },
  issues_versions: { actor: "account" },
  issues_hidden: { hidden_by: "account", hidden_by_owner: "account" },

  // Pulls: the pull part, revisions, requested reviewers, reviews, line comments and threads, drafts,
  // sessions and the review id sequences.
  pulls: {
    head_repo_id: "repo", // ? a fork's head names a repository the target doesn't have: the target's own id, or null?
    merged_by_id: "account",
    merged_by_owner_id: "account",
  },
  pull_commits: {},
  pull_revisions: { by_id: "account", by_owner_id: "account" },
  pull_reviewers: {
    reviewer_id: "account", // ? a team id where kind = 'team': IdKind has no "team"
    requested_by: "account",
  },
  reviews: { author_id: "account", author_owner_id: "account" },
  review_comments: {
    author_id: "account",
    author_owner_id: "account",
    deleted_by: "account",
  },
  review_threads: {
    resolved_by_id: "account",
    resolved_by_owner_id: "account",
  },
  // ? Drafts only their author sees: exported so nobody loses a review they were writing.
  pending_reviews: { author_id: "account", author_owner_id: "account" },
  // Its `line`, and a review comment's `line` and `original_line`, are 0 on a comment about the whole file.
  pending_comments: {},
  pull_sessions: { agent_id: "account" },
  // ? The design lists it as derived, but its migration (refs/0006) says it counts the sessions
  //   pull_sessions dropped (it keeps the newest 20), so it can't be rebuilt from pull_sessions.
  pull_session_counts: {},
  // The ids a pending review and its comments take: restore must not hand them out again.
  pull_sequences: {},
  pulls_versions: { actor: "account" },

  // Merge: auto-merge settings, and their prior versions.
  // ? A setting on the pull, but it acts: once the target's checks run, the pull merges as its enabler.
  //   Alternatively leave it out as work in flight, and say so in the pull's timeline.
  auto_merge: { enabled_by_id: "account", enabled_by_owner_id: "account" },
  merge_versions: { actor: "account" },
  // Whom a change of base was told to, as they went to approve: restored without it, each is told once more.
  pull_base_told: { account_id: "account" },
  // The head each pull's code owners were last asked at: without it a restored repository would ask
  // again an owner someone took off.
  owners_asked: {},

  // What agents said they were on about the issues here: read as comments on them are, so carried as
  // they are, and renumbered by the restore (restore-remap.ts). One that was removed has no words left
  // to carry.
  said: { home_id: "account", agent_id: "account", removed_by: "account" },

  // CI: workflows, runs, suites, check runs and jobs, statuses (history; logs travel as R2 objects).
  ci_workflows: {},
  // The repository's log retention, in days: a setting.
  ci_retention: {},
  // Whether an admin allowed pull_request_target: a setting.
  ci_pull_target: {},
  // Whether the owner's other repositories may call its workflows: a setting.
  ci_lends: {},
  // Actions variables: settings, in plain text, with no account ids.
  ci_variables: {},
  // An environment's, by its id, which the restored environment keeps.
  ci_environment_variables: { updated_by: "account" },
  // The repository's cache cap (its usage policy): a setting.
  ci_cache_policy: {},
  // ? Runs still queued or in progress stay so forever on the target: restore should mark them
  //   cancelled, or their jobs' and suites' statuses with them.
  ci_runs: {
    actor_id: "account",
    actor_owner_id: "account",
    triggering_actor_id: "account",
    triggering_actor_owner_id: "account",
    approved_by_id: "account",
    approved_by_owner_id: "account",
  },
  ci_suites: { creator_id: "account", creator_owner_id: "account" },
  ci_checks: { creator_id: "account", creator_owner_id: "account" },
  // A check run's annotations: history, keyed by its check run here; no account ids.
  ci_annotations: {},
  ci_statuses: { creator_id: "account", creator_owner_id: "account" },
  // Workflow run artifacts and step summaries: history; their bytes travel as R2 objects at
  // ci/<repo>/artifacts/<id> and ci/<repo>/summaries/<job>. No account ids.
  // ? An uploading row's upload_id and reservation_id are the source's: restore should mark it failed.
  ci_artifacts: {},
  ci_summaries: {},

  // Releases and their assets (the bytes travel as R2 objects at releases/<repo id>/<asset id>).
  releases: {
    repo_id: "repo",
    author_id: "account",
    author_owner_id: "account",
  },
  // ? Rows still `uploading` have no object: restore should drop them.
  release_assets: {
    repo_id: "repo",
    uploader_id: "account",
    uploader_owner_id: "account",
  },

  // Images in what people wrote (the bytes travel as R2 objects at images/<repo id>/<image id>).
  // Rows still `uploading`, or gone, have no object. Who pays (payer_id) stays behind.
  images: {
    repo_id: "repo",
    uploader_id: "account",
    uploader_owner_id: "account",
  },

  // Deployments: what was deployed where, how each went, and the environments.
  environments: { repo_id: "repo" },
  deployments: {
    repo_id: "repo",
    creator_id: "account",
    creator_owner_id: "account",
    said_by_id: "account",
    said_by_owner_id: "account",
  },
  deployment_statuses: {
    repo_id: "repo",
    creator_id: "account",
    creator_owner_id: "account",
  },

  // Protection: the protected patterns and their rules, each with its number here (its ruleset id
  // with the repository's), read in that order; protection_numbers the next number, never reused.
  protection: { updated_by: "account" },
  protection_numbers: {},

  // Push hooks: the registration judges every update, so a restore without it would let pushes past
  // the hooks until the next .githost/ push re-registered them. Its code travels with it. The runs
  // are history. Both name the pusher by login, never by id.
  push_hook_mods: {},
  push_hook_runs: {},

  // Files kept in Git LFS: which SHA-256 is which object under lfs/. A fork's row may name one of the
  // repository it was forked from, which is in that one's export.
  lfs_objects: { uploader_id: "account", uploader_owner_id: "account" },
  lfs_removed: { by_id: "account", by_owner_id: "account" },

  // Watches: who watches which paths, and prior versions.
  watches: { account_id: "account" },
  watches_versions: { actor: "account" },

  // Subscriptions: who watches the repository.
  repo_subscriptions: { account_id: "account" },

  // Packs: the pack index. The objects travel as R2 objects.
  // ? Exported (as main did) rather than rebuilt by listing the restored objects: its counts and cuts
  //   (bottom, heads, duplicates) aren't in R2. Its keys are rewritten to the target's prefix.
  packs: {},
};

/** Columns of exported tables an export writes as null, each with why. */
const EMPTIED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  repo_events: {
    sends:
      "what the fan-out has yet to send: other people's notifications, words included, and work in flight",
  },
};

/** Tables an export leaves out, each with why (as main's NOT_EXPORTED). */
const NOT_EXPORTED: Readonly<Record<string, string>> = {
  // Internal: the runtime's, the migrator's, the actor queue's and SQLite's.
  _cf_METADATA: "the Durable Object runtime's own table: per instance",
  _migrations:
    "recorded in the manifest (each aspect's version), checked against the target's",
  actor_queue:
    "the actor queue: work in flight; a restore must not run the source's messages",
  inboxes_told:
    "whose Inboxes on this instance were told of an issue here (notify/told-sql.ts): the target tells its own",
  // Project items: which of this instance's Projects hold each issue. Projects are the owner's, not
  // the repository's, and aren't in the export; the target's Projects add their items again.
  project_items:
    "memberships in this instance's Projects (project-items): the Projects aren't exported",
  auto_add_projects:
    "which of this instance's Projects add issues from here by themselves: the Projects aren't exported",
  auto_add_waiting: "offers to those Projects in flight (project-items/offer)",
  // Spend: what each agent spent on each issue here, told by auth (program #389). Read only through
  // the budget-read filter: a copy would hand it to whoever reads the export.
  costs:
    "what each agent spent here, on each issue and for each rule that started it (githost#114): shown only to whoever may read that agent's budget, so never copied out",
  agent_goals:
    "which issue here is an agent's goal, told by its account on this instance (githost#1131): shown only to somebody whose comment would wake it, so never copied out",
  cost_days:
    "the same spend of a rule by day, for this week's: shown only to whoever may read that agent's budget, so never copied out",
  // The export's own: a snapshot in progress.
  exports: "an export in progress: the snapshot itself",
  export_pins: "an export in progress: the packs it keeps from collection",
  export_people:
    "an export in progress: whom its rows name, exported as its people page",
  push_hook_registering:
    "push hooks' registrations per day: a rate limit's count, started afresh on the target",
  push_hook_tried:
    "the mods tried today: a rate limit's count, started afresh on the target",
  push_hook_spent:
    "what each hook has done about one cause lately: a limit's count, started afresh on the target",
  push_hook_schedules:
    "when each schedule hook runs next, and its last run: planned again from the registration on the target",
  push_hook_starts:
    "the agents hooks asked to start lately: a limit's count, and answers awaited from the source's auth",
  push_hook_calls:
    "the hooks calling out right now: work in flight, whose calls are to the source",
  push_hook_rates:
    "what hooks' calls have used of the API this hour: a limit's count, started afresh on the target",
  push_hook_wakes:
    "the agents hooks asked to look now this past hour: a limit's count, started afresh on the target",
  push_hook_secrets:
    "an administrator's leave for mods to send an Actions secret to outside origins: carried along, it would hold for whatever secret the target set under that name, which nobody there agreed to. Granted again on the target, once its secrets are set",

  // A copy of the owner's: the org's issue types, read again from the target's Tenant.
  issue_types_held:
    "the owner organization's issue types as last read: read again from the target's Tenant",
  issue_types_read: "when issue_types_held was read: read again on the target",

  // Repository state that is the source's alone: its delete, restore and transfer sagas.
  repo_deletion: "a deletion in progress",
  object_purge:
    "a deletion in progress: how far its purge has deleted its objects",
  repo_restore: "a restore of a deleted repository in progress",
  repo_transfer: "a transfer in progress",
  lfs_missing:
    "which files kept in Git LFS a push named and nobody has sent here",
  lfs_named:
    "which files kept in Git LFS the commits of a fork's pull request name, and whom to ask for them",
  lfs_followed:
    "how far a fork has taken the files of the repository it was forked from",
  lfs_purge:
    "a deletion in progress: how far its purge has deleted its Git LFS files",
  lfs_gone: "Git LFS files let go of, waiting to be deleted from R2",
  images_payers:
    "whose storage the source's images count against: a restored image counts with the repository",

  // The audit log: who could reach the source, and who changed it. It stays with the source and its
  // owner's Tenant, where nobody can alter it; a file somebody holds isn't a record of that.
  audit_log: "the audit log of the source's access: kept there",
  audit_names: "what the accounts in the source's audit log were called",
  audit_act: "the audit log's act in force: empty between changes",
  audit_out: "audit entries in flight to the source's Tenant",
  // Objects made through the API that no ref reaches yet.
  made_objects:
    "objects nothing points at, which go after 7 days: an export carries what its refs reach",
  made_expiry: "when those go: the target has none to expire",

  // Refs: derived and in flight.
  ref_facts:
    "derived: kept by triggers on refs and ref_log as the rows are restored",
  kept_expiry:
    "the expiry pass's mark: restore arms it again for the kept tips it restores",

  // Events: delivery.
  repo_retention:
    "when the source's next retention step is due, and the size last warned about: the target's own events arm its own",

  // The stream from the log: delivery to the payer's Tenant and to Inboxes.
  stream_fanout:
    "how far the source's fan-out went: the target's starts past its restored events",
  stream_behind:
    "the source's destinations behind: the target's own are its own",
  stream_held: "items held for the source's destinations behind",

  // Forks: the fork ledger. A restore is a repository of its own.
  fork_network: "a fork network's id: a restore is a repository of its own",
  forks: "a fork network's members: a restore is a repository of its own",
  repo_subscription_count:
    "derived: counted again from repo_subscriptions once the rows are restored",
  fork_count:
    "how many of those are public and not deleted: derived with forks, and a restore, a repository of its own, starts at none",
  fork_outgoing:
    "a fork's pulls into other repositories of its network: a restore is a repository of its own",
  fork_pull_heads:
    "the fork heads this repository stored: a restore is a repository of its own, with every object its pulls reach in its own packs",
  fork_pull_copies:
    "the bytes those hold of pulls whose author can't write: derived, with fork_pull_heads",
  fork_parent_told:
    "what this fork last heard of its parent, by the parent's own event numbers: a restored copy hears afresh",
  fork_tellings:
    "what this repository last told its forks, by its own count: a restore is a repository of its own, with none",
  fork_heads_told:
    "what this repository's fork heads last told it: a restore is a repository of its own",
  fork_held:
    "packs borrowed for a deleted fork's pulls: a restore is a repository of its own, with every object its pulls reach in its own packs",
  pull_outgoing:
    "a fork's pulls into other repositories of its network: a restore is a repository of its own",

  template_start:
    "a template's files on their way here: a restore is a repository of its own, with the source's branches",

  // Imports and packs: work in flight, and derived pack state.
  imports: "imports in flight",
  receives: "pushes in flight",
  pack_jobs: "pack jobs in flight",
  pack_roots:
    "reclaim's roots as of its last sync: derived from the roots, and a restored repository seeds its own",
  pack_roots_base:
    "the roots object in force: a restored repository stores its own",
  pack_roots_changed:
    "changes to roots reclaim hasn't folded in yet: derived, and a restored repository seeds its own",
  pack_job_roots:
    "the roots the last pack job was given, kept for the next: derived, and a restored repository's first job copies its own",
  pack_work: "the pack aspect's marks and cursors: restore arms its own",
  pack_garbage: "packs awaiting deletion",
  pack_covers:
    "clones' covers, derived from the packs and refs: a restored repository builds its own when a clone asks",
  pack_cover_heads:
    "the oids a cover was built from: derived, with pack_covers",
  pack_reach:
    "the last scan's reachable set, an R2 object under the source's prefix: derived; a restore has none until its first scan, and until then reads every listed pack whole",
  commit_removals:
    "removals of a commit in flight: each holds the commit it removes, which an export must not carry",
  push_bypasses:
    "push protection's placeholders and bypasses, each its pusher's for 3 hours at most: work in flight, which a restore drops (a pusher pushes again and takes a new one)",
  pack_live:
    "the reclaim scan's findings: the next scan records them again from the restored packs",

  code_front:
    "the front page's answers for the default branch: worked out again from git",

  // Search: derived.
  code_index: "code search manifest: its segments are rebuilt from git",
  commit_index: "commit search: rebuilt from git by the history walk",
  commit_walk:
    "commit search's walk state: a restored repository walks its history afresh",
  commits_fts: "commit search's FTS index over commit_index: rebuilt with it",
  commits_fts_config: "FTS5's own table for commits_fts",
  commits_fts_data: "FTS5's own table for commits_fts",
  commits_fts_docsize: "FTS5's own table for commits_fts",
  commits_fts_idx: "FTS5's own table for commits_fts",
  wiki_pages:
    "a wiki's pages for its search: read again from git by the first search",
  wiki_indexed: "the commit wiki_pages is whole at: derived with it",
  wiki_pages_fts:
    "the wiki search's FTS index over wiki_pages: derived with it",
  wiki_pages_fts_config: "FTS5's own table for wiki_pages_fts",
  wiki_pages_fts_data: "FTS5's own table for wiki_pages_fts",
  wiki_pages_fts_docsize: "FTS5's own table for wiki_pages_fts",
  wiki_pages_fts_idx: "FTS5's own table for wiki_pages_fts",
  wiki_share_out:
    "the pages a wiki still has to hand its repository: marked again as a restored wiki indexes its pages",

  // Issues: marks, work in flight, derived counts.
  issues_sweep:
    "the retention sweep's mark: restore arms it for the versions and tombstones it restores",
  issue_closing:
    "closing-keyword ranges in flight: a restore must not close issues again",
  open_pulls: "derived: kept by triggers on issues as the rows are restored",
  issue_state_counts:
    "derived: kept by triggers on issues as the rows are restored",
  milestone_counts:
    "derived: kept by triggers on issues as the rows are restored",
  environment_count:
    "derived: kept by triggers on environments as the rows are restored",
  reaction_counts:
    "derived: kept by triggers on reactions as the rows are restored",

  // Sends.
  sends:
    "what each send with an id made, so one sent again posts once: whoever would send again sends to the source, not to a repository made from it",

  // Pulls: marks and derived.
  pulls_sweep:
    "the retention sweep's mark: restore arms it for the versions and tombstones it restores",
  pull_review_counts:
    "derived: kept by triggers on reviews and review_comments as the rows are restored",
  review_verdicts: "derived: rebuilt from reviews with pulls/0006's query",

  // Merge: computed facts, marks, and the queue (work in flight).
  merge_checks:
    "derived: mergeability and code owners, computed again by merge/compute",
  merge_walks:
    "derived: how far each base's walk has come; a restore's first checks every open pull",
  merge_open: "derived: the open pulls by base, rebuilt from pulls and issues",
  merge_attempt: "merge/auto's mark: work in flight",
  merge_sweep:
    "the retention sweep's mark: restore arms it for the versions it restores",
  merge_queue_entries:
    "the merge queue: work in flight (groups built on the source); the pulls stay open and leave the queue",
  merge_queue_ticks: "the merge queue's marks: work in flight",

  // CI: derived, caches and work in flight.
  ci_check_latest:
    "derived: the newest check per (head, name), rebuilt from ci_checks",
  ci_status_latest:
    "derived: the newest status per (oid, context), rebuilt from ci_statuses",
  ci_run_counts:
    "derived: kept by triggers on ci_runs as the rows are restored",
  ci_logs_zips: "CI log ZIPs: a cache, built again on the next download",
  ci_prune_armed:
    "work in flight: the one queued log prune; a restore arms its own for the logs it restores",
  ci_dispatch_armed: "CI work in flight: the dispatcher's mark",
  ci_dispatches: "CI work in flight: a restore must not start runs",
  ci_registrations: "CI work in flight",
  ci_plans:
    "CI work in flight: what an unfinished run goes on with; a restore must not start its jobs",
  ci_plan_calls:
    "CI work in flight: the reusable workflows an unfinished run calls",
  ci_job_plans:
    "CI work in flight: where each job of an unfinished run is, its container included",
  ci_pump: "CI work in flight: the one queued pump's mark",
  ci_computers:
    "the computers offered for workflows, which belong to this instance's accounts: offered again on the target",
  ci_listeners:
    "derived: read again from the default branch's workflows at the next push or issue",
  ci_schedules:
    "CI work in flight: a restore must not start runs; read again at the next push or issue",
  ci_default_state:
    "derived: what the two tables above were read at, and the queued schedule's mark",
  ci_job_rates:
    "CI work in flight: what running jobs' tokens have used of the API this hour",
  ci_concurrency:
    "CI work in flight: who holds and who waits on a concurrency group",
  ci_caches:
    "the dependency cache: a cache, written again by the next runs (its archives aren't exported)",
  ci_secrets:
    "Actions secrets are sealed under this instance's DATA_KEYS and bound to this repository's id, so they open nowhere else: they are set again on the target",
  ci_environment_secrets:
    "an environment's secrets, sealed as ci_secrets are: they are set again on the target",
  ci_reviews:
    "who waits at an environment and who approved: a job's, and a restored repository's jobs don't go on",
  ci_review_asks:
    "which reviewers were told that a run waits for them: as ci_reviews, over with the jobs it's for",
  ci_secrets_key:
    "the sealed-box key pair for Actions secrets, its private half sealed to this instance and repository: the target makes its own on first use",

  // Overlaps: each open branch's paths, from merge/compute (its migration: nothing is exported).
  overlap_branches:
    "derived: each open branch's paths, measured again by its pull request's next merge/compute",

  // Whether the default branch passes: worked out from checks, which aren't carried.
  default_checks: "derived: worked out again from the branch's next checks",
  default_checks_standing:
    "derived: which checks last failed on the branch, worked out again with it",
  default_checks_links:
    "derived: the issues that name a failure, while it lasts",

  // When each agent was last at work here, which a copy elsewhere can't say of itself.
  agent_acted:
    "derived: when each agent last did something in the source, and nobody has been at work in a restore yet",

  // Watches: the watches are exported; their index, pushes in flight and marks are not.
  watch_globs: "derived: rebuilt from watches.paths, as a watch's write does",
  watch_glob_count:
    "derived: its triggers count watch_globs again as a restore rebuilds them",
  watch_once_count:
    "derived: its triggers count the watches on a thing again as a restore puts them back",
  watch_pending: "watch notices in flight: a restore must not send them again",
  watches_marks:
    "the watches aspect's marks: restore arms the sweep for the versions it restores",

  // Webhooks (plat-webhooks, 2026-12-15): neither travels. A hook's secret is sealed under this
  // instance's DATA_KEYS and bound to this repository's id, so it opens nowhere else; and a restore
  // must not start sending the repository's events to outside URLs on its own. Hooks are set again
  // on the target by its admins.
  webhooks:
    "hooks send events outside: a restore must not start them, and each secret is sealed to this instance and repository",
  webhook_deliveries:
    "the source's delivery log: what it sent, from it, past 30 days not kept anyway",

  // Mirror: not carried. It pushes to an outside host with a key saved on this instance and given to
  // the mirror by the person who set it up; a restore must not start pushing anywhere on its own, and
  // the key isn't there. The target's admins set it up again.
  mirror:
    "a mirror pushes outside with a key saved here and given by its setter: a restore must not start it",

  // The import from GitHub: not carried. While it runs its row holds a GitHub token, sealed to this
  // instance, repository and run, and a restore must not go on asking GitHub as somebody. What came is
  // in the issues' own tables, each with its author on GitHub.
  github_import:
    "a copy from GitHub under way holds its starter's token, sealed here: a restore must not go on with it",
  github_files:
    "which files in Git LFS a copy from GitHub is still to bring: a restore doesn't go on with it",
};

/** Columns holding JSON that names ids (account/repo/network) inside it: restore must rewrite them. */
const JSON_IDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  acts: {
    chain: "array of account ids (an agent's chain, its maker first)",
  },
  ci_runs: {
    approvers:
      "array of account ids (whom a run held for approval told), or null",
  },
  // ? Payloads differ by type and are untyped (Events.Def payload). Known: {assignee, handedFrom:
  //   {accountId, ownerId}} on *.assigned, {reviewer, team}
  //   on *.review_requested, {sourceRepoId} (repo) on cross-references, {parentId} (repo) on
  //   repo.created, {from, to} (accounts) on repo.transferred, {forkId (repo), ownerId} on
  //   repo.forked, {other: {agentId, ownerId}} on overlap.found, accountId on record.file_changed.
  //   A test should walk every emit site.
  repo_events: {
    payload:
      "per type: account ids (assignee, reviewer, handedFrom.{accountId, ownerId}, stopped.{accountId, ownerId}, tell[].accountId, ownerId, other.{agentId, ownerId}, accountId), repo ids (sourceRepoId, parentId, forkId)",
    mentions: "array of account ids, or null",
  },
  // ? sourceRepoId names the source's repository (this one, or another the target may not have):
  //   this one maps to the target's id, others can't be resolved. `team` is a team id.
  issue_events: {
    data: "per event: assignee (account) and handedFrom {accountId, ownerId} on assigned/unassigned; reviewer (account), team (team id) and handedFrom on review_requested/review_request_removed; handedFrom on auto_merge_disabled; stopped {accountId, ownerId} on auto_merge_disabled/removed_from_merge_queue; sourceRepoId (repo) on cross-referenced",
  },
  issue_comments: {
    reach:
      'object keyed by account id: {"<account id>": "now" | "send"}, or null',
  },
  issues_hidden: {
    row: "a deleted issue's issues row as json_object, by column name: author_id, author_owner_id, closed_by_id, closed_by_owner_id and edited_by are accounts; null once purged",
  },
  issues_versions: {
    prior:
      "by thing_id: issue/<n>/assignees an array of account ids; issue/<n>/state {closedById, closedByOwnerId}; others (title, body, labels, milestone, lock, comment, label, milestone) hold none",
  },
  pulls: {
    waiting_on: "{kind, accounts: array of account ids}",
  },
  // ? teams holds team ids, which IdKind doesn't cover (teams are the owner org's, by slug on the target).
  reviews: {
    teams: "array of team ids (the reviewer's teams, for code owners)",
    reach:
      'object keyed by account id: {"<account id>": "now" | "send"}, or null',
  },
  review_comments: {
    reach:
      'object keyed by account id: {"<account id>": "now" | "send"}, or null',
  },
  pulls_versions: {
    prior:
      "by thing_id: pull/<n>/reviewers {accounts: account ids, teams: team ids}; thread/<root> {resolvedById, resolvedByOwnerId}; review/, review-comment/, pending/ (body, comments), base, draft hold none",
  },
  merge_versions: {
    prior:
      "pull/<n>/automerge: {enabledBy: {accountId, ownerId}, method, commitTitle, commitMessage}, or null",
  },
  watches_versions: {
    // ? Not JSON: thing_id is text with the account id in it, and it's the primary key.
    thing_id: "text 'watch/<account id>/<watch id>'",
  },
  // ? bypassTeams holds team ids (with their slugs, which could re-resolve them on the target).
  protection: {
    rule: "{bypass: array of account ids, bypassTeams: [{id (team id), slug}], off: {byId (account)} or null, …}, or null",
  },
  // ? Its reviewers' ids are the target's to resolve, or nobody there may approve.
  environments: {
    rules:
      "{reviewers: [{kind: account or team, id}], waitMinutes, preventSelfReview, refs}",
  },
  // ? Not JSON: storage keys that name a repository, rewritten to the target's prefix as main did.
  packs: {
    key: "text 'r<repo id>/<name>.pack' (a fork's borrowed pack names its owner's repo id)",
    merged: "comma-separated keys as in `key`, or null",
  },
};

export { EMPTIED, EXPORTED, JSON_IDS, NOT_EXPORTED };
