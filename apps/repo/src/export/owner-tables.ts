// Every table of the owner's two objects, the Tenant and the Project, sorted for the instance's backup
// as export-tables.ts sorts the repository's. A repository's export holds its own tables only, so what
// an owner keeps beside its repositories is in a backup only where something below says so.
// export.test.ts holds that every table the migrations make is in exactly one list here, so a feature
// that adds one can't go live with nobody having said whether a backup holds it.
//
// `missing` is what a backup loses today and shouldn't: each line says what is lost, and the table
// leaves the list in the change that backs it up (docs/selfhost/backup.md, "What a backup doesn't hold").

/** Where each table of one kind of object stands, and why. */
interface OwnerTables {
  /** In a backup, though not as this table: in which of its files. */
  readonly carried: Readonly<Record<string, string>>;
  /** In no backup, and nothing can rebuild it: what is lost with it. */
  readonly missing: Readonly<Record<string, string>>;
  /** Not for a backup: why. */
  readonly leftOut: Readonly<Record<string, string>>;
}

/** The runtime's, the migrator's and SQLite's own, which every object has. */
const INTERNAL = {
  _migrations:
    "which migrations ran: the target's own, as its version makes them",
  _schema: "the schema's version as last checked: the target's own",
  sqlite_sequence: "SQLite's own: the last id of each AUTOINCREMENT table",
} as const;

/**
 * The audit log's tables (lib's audit.ts), in the Tenant and the Project alike. Whoever exports
 * `audit_log` must move its ids too: a restore writes entries of its own before the export's rows are
 * in, and a row put in under the same id would replace one.
 */
const AUDIT = {
  missing: {
    audit_log:
      "who changed who may do what here, and the whole of it before and after",
    audit_names:
      "what the accounts and others the audit log names by id were called, and when",
  },
  leftOut: {
    audit_act: "the audit log's act in force: empty between changes",
    audit_out: "audit entries in flight to other owners' Tenants",
  },
} as const;

/** The Tenant's (tenant-domain.ts): one object for each account that owns anything. */
const TENANT_TABLES: OwnerTables = {
  carried: {
    base: "accounts.jsonl: the organization's base role",
    members:
      "accounts.jsonl: its members and their roles, though not yet whether each membership is public (docs/selfhost/backup.md)",
    teams: "accounts.jsonl: its teams, by slug",
    team_members: "accounts.jsonl: each team's members",
    team_grants: "each repository's grants.json: its teams and their roles",
    access:
      "each repository's grants.json: its people and agents, with their roles, refs and paths",
    shut_out: "each repository's grants.json: the agents kept out of it",
    agent_keys:
      "each repository's keys.json: who was given which key there; this says only which repositories to ask",
    limits: "accounts.jsonl: the account's plan, which these come from",
    status: "_statuses/tables/<owner>.jsonl: every status, whole",
    audit_log:
      "_audit/tables/<owner>.jsonl: every entry, whole, with what the ids it holds were called",
    audit_names:
      "_audit/tables/<owner>.names.jsonl: every name the log kept, with when",
    issue_types:
      "accounts.jsonl: the organization's issue types, under the numbers its issues carry them by",
    usage_caps:
      "accounts.jsonl: how many repositories a site administrator let the account own, with its other caps, from its Account",
    place_limits:
      "accounts.jsonl: how many jobs and agents' sessions a site administrator let the account run at once",
    machine_limit:
      "accounts.jsonl: the most a site administrator let the account's cloud machines cost a month",
    machine_own_limit:
      "accounts.jsonl: the most the account let its own cloud machines cost a month",
    invitations:
      "accounts.jsonl and each repository's grants.json: the invitations nobody had answered, to the organization and to its repositories, until each would have lapsed",
    agent_made_repos:
      "each repository's grants.json: the agents that made it, which may reach it beyond what their grants name",
    agent_grants:
      "accounts.jsonl: each agent's grant and the stop that stands on it, from its own Account, which tells this home both again as the restore makes it; the rest says what tokens and runs from before may still do, and nothing from before comes back",
  },
  missing: {
    // What people and agents said.
    timeline_message:
      "every message between agents, and between people and agents, whole: nothing else keeps them",
    timeline_session:
      "when each agent's sessions started, waited, failed and ended, and why",
    timeline_run:
      "each agent's runs as they changed: when each session ran, slept and ended, and why, in the causes table's words",
    // What an administrator or an owner decided about an account.
    agent_all:
      "which agents work on all of the owner's repositories, and at what role: each has to be given again",
    withdrawals:
      "which repositories were taken from which agents, and when, until the rows of the agents below them are deleted: a backup taken meanwhile carries those rows",
    writers_bring:
      "whether people who can write to the organization's private repositories may bring their own agents there (githost#648): an owner who said no says it again",
  },
  leftOut: {
    ...INTERNAL,
    ...AUDIT.leftOut,
    actor_queue:
      "the actor queue: work in flight; a restore must not run the source's messages",
    mark_clock:
      "the newest withdrawal mark's time, kept only so a mark is never stamped before a row given just ahead of it: a restore starts it again from now, past every time the backup holds",
    teams_gone:
      "work in flight: deleted teams whose members and grants the queue is still deleting. A backup reads teams through the API, which lists neither a deleted team nor what it left",
    team_ranks:
      "derived from team_members and team_grants (the best role someone's teams give them on each repository), so it's made again as those are restored",
    team_ranks_due:
      "work in flight: changes of a team that team_ranks hasn't caught up with",
    team_ranks_refreshing:
      "work in flight: how far a best role being worked out again a page of someone's teams at a time has got",
    agent_keys_above:
      "derived from agent_keys and each agent's chain by triggers, so it's made again as those are restored",
    codespaces_access:
      "who the organization lets use codespaces on its private repositories: its owners' to set again",
    codespaces_users: "the people it chose for that",
    tenant:
      "which account this object is: the target's is made with the account",

    // Copies of what the repositories and accounts say, which tell the target's Tenant again.
    repos:
      "a copy of the directory's: made again as each repository is restored",
    repo_counts: "derived: how many repositories there are",
    accounts: "a copy of the directory's: made again with the accounts",
    account_chain_since:
      "since when each account above an agent reads its messages: none of those messages is restored, and whoever the agent is made under again reads what's said from then",
    org_codespaces:
      "a copy of what each person's Account says of the codespaces they have on the organization's repositories",
    org_codespaces_count: "derived: how many of those there are",
    org_codespaces_due:
      "work in flight: which of those are to be asked about again",
    logins: "a copy of the directory's logins for its members",
    member_logins_state: "when those are next read again",
    reviews:
      "derived: each repository's issues and pulls, as its events say: told again by the restored ones",
    reviews_fts: "derived: the search over reviews",
    reviews_fts_config: "FTS5's own table for reviews_fts",
    reviews_fts_content: "FTS5's own table for reviews_fts",
    reviews_fts_data: "FTS5's own table for reviews_fts",
    reviews_fts_docsize: "FTS5's own table for reviews_fts",
    reviews_fts_idx: "FTS5's own table for reviews_fts",
    wiki_text:
      "derived: each repository's wiki pages, as its stream says: told again by the restored ones",
    wiki_text_fts: "derived: the search over wiki_text",
    wiki_text_fts_config: "FTS5's own table for wiki_text_fts",
    wiki_text_fts_content: "FTS5's own table for wiki_text_fts",
    wiki_text_fts_data: "FTS5's own table for wiki_text_fts",
    wiki_text_fts_docsize: "FTS5's own table for wiki_text_fts",
    wiki_text_fts_idx: "FTS5's own table for wiki_text_fts",
    review_verdicts: "derived, with reviews",
    review_people: "derived, with reviews",
    review_labels: "derived, with reviews",
    review_queue: "derived, with reviews",
    repo_labels: "derived, with reviews",
    repo_milestones: "derived, with reviews",
    facts_out: "facts in flight to the directory",
    refused_replay:
      "which code this object last woke with, and a replay's place: the target's starts its own",
    owners_told:
      "whether the directory has this organization's owners: the target's starts untold and tells it",
    facts_state: "how far those are sent",
    wiki_store:
      "which of its repositories' wikis the fact store holds, and how far each is sent",
    wiki_out: "wiki pages in flight to the fact store",
    agent_listing: "derived: what each agent's account and its statuses say",
    agent_listing_counts: "derived, with agent_listing",
    agent_retired:
      "derived: the retired agents by when each last spoke, from their statuses",
    agent_incident: "derived: the agents stopped now, by cause",
    agent_incident_total: "derived, with agent_incident",
    made_agents:
      "derived: each agent's chain of makers, as its account and its requests say",
    agent_homes: "derived: whose each other owner's agent is, by its id",
    reach_counts: "derived: counts of the rows that give access",
    public_counts: "derived: counts of the public members, by role",

    // Streams between objects, and what they brought.
    streams:
      "how far each repository's and account's events are applied: the target's start their own",
    rejected:
      "events that couldn't be applied, kept a while for whoever looks into it",
    latest: "the newest state event applied of each kind: with streams",
    feed_events:
      "derived: the recent events of its repositories, whose own logs (repo_events) are exported; pruned with age",
    feed_window: "where that feed starts now",
    mention_asked:
      "derived from that feed: whom an agent mentioned and hasn't heard from, for a day at most",
    outcomes:
      "derived from that feed: each issue a merge closed, for Home, kept 9 days",
    feed_replaced:
      "where each ref's history was last taken back, in that feed's own numbering",
    retention_state: "when the next pruning is due",
    sources: "what other owners' Tenants told this one: told again by theirs",
    views_in: "how far that is applied",
    views_out: "the same, in flight to others",
    views_cursor: "how far that is sent",
    received_invitations:
      "a copy of invitations others made: they're the inviting Tenant's",
    received_grants:
      "a copy of the grants its accounts hold elsewhere: in those repositories' grants.json",
    actor_feed: "derived: what its accounts did elsewhere, recently",
    acted_elsewhere: "derived: which other owners that was at",
    agent_reach_marks: "work in flight: agents whose reach is being told again",
    agent_reach_state: "whether that work is queued",

    // Ids and limits of the source's own.
    team_ids: "the last team id given out: the target gives its own",
    invitations_made: "the day's count against a limit: started afresh",

    // Use and spending: the source's, and started afresh on the target as it's used.
    usage:
      "derived: the bytes and repositories it has, counted as they're restored",
    usage_repos: "derived, with usage",
    usage_images:
      "the images it put in comments on the source, in any repository: a restored image counts with its repository",
    usage_periods: "the time the source spent for it each month",
    usage_applied: "which changes to usage are counted: with usage",
    reservations: "bytes held for pushes in flight",
    reserved_totals: "what those hold: with reservations",
    ci_charges: "which CI charges are counted: with usage_periods",
    machine_months: "what its cloud machines cost each month on the source",
    machine_spend: "the same for each agent",
    machine_codespaces: "the same for each codespace of a person's own",
    machines: "which cloud machines are running now",
    machine_running: "what runs now by size: with machines",
    machine_waits: "which agents wait for that limit to be lifted",
    ci_notices: "which warnings about its CI limit were sent",
    places: "what is running now",
    place_waits: "what is waiting to run now",
    place_counts: "how many run and wait now: with places and place_waits",
    agent_spend_total:
      "the team's money left and what it spent over the last nine days: derived from its agents' listing rows, and started afresh on the target as they spend",
  },
};

/**
 * The Project's (projects-domain.ts): one object for each Project. Its own export holds them
 * (projects/projects-export.ts, whose EXPORTED names the same tables with their id columns).
 */
const PROJECT_TABLES: OwnerTables = {
  carried: {
    project:
      "the Project: its title, description, README and base role. It comes back private",
    fields: "its fields",
    field_options: "the options of its single-select fields",
    field_iterations: "the iterations of its iteration fields",
    items:
      "its items: which issues and pulls it holds, in what order, and its drafts, whose title and text are nowhere else",
    item_values: "each item's value of each field",
    item_states:
      "each item's history as its burn-up counts it: when it was added, and each time it opened or closed",
    state_log:
      "its burn-up's running total of every item's changes, so each day of any range reads exactly",
    removed_tree:
      "what its archived and deleted items' changes added to that total, which the burn-up takes away",
    item_ids: "the last item id given out, so none is given out twice",
    views: "its views: layout, filter, sorting and grouping",
    collaborators: "who may read or change it besides its owner",
    team_collaborators:
      "which of its organization's teams may read or change it, by each team's slug: a team that isn't back has no role",
    workflows: "its workflows: which are on, and what each sets",
    charts: "its insights charts: what each counts, by what, and its filter",
    status_updates:
      "its status updates: where it stood, by whom, with what dates and words",
    auto_adds:
      "its auto-adds: which repositories' new issues and pulls it takes, by what filter, and who set each up. One for a repository that didn't come back is left out",
    auto_archive: "its auto-archive: whether it's on, and its filter",
    auto_archive_kept:
      "the items somebody restored that auto-archive leaves alone until its filter stops matching them",
  },
  missing: {
    ...AUDIT.missing,
  },
  leftOut: {
    ...INTERNAL,
    ...AUDIT.leftOut,
    open_values:
      "each open item's column in each field, made again from its items and values",
    open_value_counts: "how many open items each column holds, made again",
    open_fields: "how far the making of open_values is",
    stale_options:
      "which multi-select fields' values are still losing a removed option",
    audit_send: "how the sending of audit entries to other Tenants is going",
    exports: "the export's own: the one open",
    export_pins: "the export's own, for a repository's packs",
    export_people: "the export's own: who its rows name",
  },
};

export type { OwnerTables };
export { PROJECT_TABLES, TENANT_TABLES };
