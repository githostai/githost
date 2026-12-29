// Navigation registries: the global sections, the create menu, the avatar menu and the
// repository tabs. Every entry says whether its page exists (`enabled`); a disabled entry is
// never rendered, so nothing in the shell leads to a dead end. A stream that ships a page flips
// its entry to enabled (or makes it conditional) here, in the same landing. docs/contributing/ui.md, "Adding a
// repository tab".
import type { Me, RepoDetail, RepoPermissions } from "./api";
import { viewerCan } from "./can.ts";
import {
  activityPath,
  agentsPath,
  codespacesPath,
  newCodespacePath,
  branchesPath,
  releasesPath,
  deploymentsPath,
  tagsPath,
  dashboardPath,
  notificationsPath,
  orgPath,
  orgPeoplePath,
  orgAgentsPath,
  orgAgentsSettingsPath,
  orgSettingsPath,
  ownerProjectsPath,
  runnersPath,
  yourOrgsPath,
  githubImportPath,
  newOrgPath,
  bringPath,
  newRepoPath,
  profilePath,
  repoActionsPath,
  repoIssuesPath,
  repoPath,
  repoPullsPath,
  modsPath,
  repoSettingsPath,
  reposPath,
  settingsPath,
  teamPath,
} from "./format.ts";
import type { IconName } from "../components/icons";
import { startProgramPath } from "./start-program.ts";

/** The global sections, shown in the navigation drawer (and, wide, beside the brand). Home has no
 *  item: the brand is its link ("githost, Home"), as GitHub's mark is, and a repository's first tab
 *  is its Overview, so the word means one thing. No "Pull requests" section either: the words mean
 *  one repository's tab. Every pull request across your repositories is /pulls, reached from Home
 *  ("All pull requests"), which it belongs to. */
export type SectionKey = "home" | "repos" | "agents" | "activity";
export interface Section {
  key: SectionKey;
  label: string;
  href: string;
  icon: IconName;
}
export const HOME: Section = {
  key: "home",
  label: "Home",
  href: dashboardPath(),
  icon: "home",
};
export const SECTIONS: readonly Section[] = [
  { key: "repos", label: "Repositories", href: reposPath(), icon: "repo" },
  { key: "agents", label: "Agents", href: agentsPath(), icon: "people" },
  { key: "activity", label: "Activity", href: activityPath(), icon: "pulse" },
];

/** A link in a header menu. */
export interface MenuLink {
  label: string;
  href: string;
  icon: IconName;
  enabled: boolean;
}

/** The "+" menu. Empty until a create page exists; the header hides the button while it is. */
export function createMenu(me: Me): MenuLink[] {
  const all: MenuLink[] = [
    {
      label: "Ask for something new",
      href: startProgramPath(),
      icon: "rocket",
      enabled: me.kind === "user",
    },
    {
      label: "New repository",
      href: newRepoPath(),
      icon: "repo",
      enabled: true,
    },
    {
      label: "Copy a project from GitHub",
      href: bringPath(),
      icon: "arrow-down",
      enabled: me.kind !== "admin",
    },
    {
      label: "New agent",
      href: `${settingsPath("agents")}?new=1`,
      icon: "cpu",
      enabled: true,
    },
    {
      // Only a person has codespaces of their own. Offered without asking whether this githost makes
      // them: where it doesn't, the page says so in a line.
      label: "New codespace",
      href: newCodespacePath(),
      icon: "terminal",
      enabled: me.kind === "user",
    },
    {
      label: "New organization",
      href: newOrgPath(),
      icon: "organization",
      enabled: true,
    },
  ];
  // The administrator token owns nothing: people and agents create repositories (POST /user/repos),
  // and only people create organizations (POST /api/v3/admin/organizations makes its creator the owner).
  return all.filter(
    (l) =>
      l.enabled &&
      (l.href !== newRepoPath() || me.kind !== "admin") &&
      (l.href !== newOrgPath() || me.kind === "user"),
  );
}

/** The avatar menu, after the "signed in as" header. Sign out is a form, rendered separately. */
export function avatarMenu(me: Me): MenuLink[] {
  const all: MenuLink[] = [
    {
      label: "Your profile",
      href: profilePath(me.name),
      icon: "person",
      enabled: true,
    },
    {
      label: "Your repositories",
      href: reposPath(),
      icon: "repo",
      enabled: true,
    },
    {
      label: "Your codespaces",
      href: codespacesPath(),
      icon: "terminal",
      // Only a person has codespaces of their own. The page is theirs whether or not this githost
      // makes new ones: it lists those they have, so the header asks nothing to offer it.
      enabled: me.kind === "user",
    },
    {
      label: "Your organizations",
      href: yourOrgsPath(),
      icon: "organization",
      enabled: true,
    },
    {
      label: "Notifications",
      href: notificationsPath(),
      icon: "bell",
      enabled: true,
    },
    { label: "Settings", href: settingsPath(), icon: "gear", enabled: true },
    // The documentation, public on every instance (pages/docs).
    { label: "Docs", href: "/docs", icon: "book", enabled: true },
  ];
  return all.filter((l) => l.enabled);
}

/** What a repository tab can know about its repository when deciding to show itself. */
export interface RepoTabContext {
  name: string;
  /** What the viewer may do; undefined where the repository wasn't read. */
  permissions?: RepoPermissions | undefined;
  openPulls?: number | null | undefined;
  openIssues?: number | null | undefined;
  /** The repository's wiki is on (GitHub's `has_wiki`, on by default). Unknown shows the tab. */
  hasWiki?: boolean | undefined;
  /** The viewer may open its Agents page. Unknown hides the tab. */
  agentsPage?: boolean | undefined;
}

export type RepoTabKey =
  | "overview"
  | "code"
  | "issues"
  | "pulls"
  | "projects"
  | "agents"
  | "actions"
  | "wiki"
  | "settings";
export interface RepoTab {
  key: RepoTabKey;
  label: string;
  icon: IconName;
  href: (repo: string) => string;
  count?: (ctx: RepoTabContext) => number | null | undefined;
  /** Whether the tab's page exists (and, for this repository and viewer, is worth showing). */
  enabled: boolean | ((ctx: RepoTabContext) => boolean);
}

/**
 * The repository tabs, in order. Code: files (with the README), branches, commits, compare and Activity. Settings
 * shows to whoever may change them.
 */
export const REPO_TABS: readonly RepoTab[] = [
  /** The repository's front page: what it is, how to start with it, who has access, what happened
   *  lately, and each part its files hold (a status, a plan, issues), as far as they go. */
  {
    key: "overview",
    label: "Overview",
    icon: "book",
    href: repoPath,
    enabled: true,
  },
  { key: "code", label: "Code", icon: "code", href: codeHome, enabled: true },
  {
    key: "issues",
    label: "Issues",
    icon: "issue-opened",
    href: (r) => repoIssuesPath(r),
    count: (c) => c.openIssues,
    enabled: true,
  },
  {
    key: "pulls",
    label: "Pull requests",
    icon: "git-pull-request",
    href: repoPullsPath,
    count: (c) => c.openPulls,
    enabled: true,
  },
  /** The repository's linked Projects (GitHub's Projects v2). */
  {
    key: "projects",
    label: "Projects",
    icon: "table",
    href: (r) => `${repoPath(r)}/projects`,
    enabled: true,
  },
  /** What agents say they're doing here, and what they got done (githost#257). */
  {
    key: "agents",
    label: "Agents",
    icon: "cpu",
    href: (r) => `${repoPath(r)}/agents`,
    enabled: (c) => c.agentsPage === true,
  },
  {
    key: "actions",
    label: "Actions",
    icon: "play",
    href: repoActionsPath,
    enabled: true,
  },
  /** The repository's wiki (program#395): its pages, read like the docs, in `<repo>.wiki`. */
  {
    key: "wiki",
    label: "Wiki",
    icon: "pages",
    href: (r) => `${repoPath(r)}/wiki`,
    enabled: (c) => c.hasWiki !== false,
  },
  {
    key: "settings",
    label: "Settings",
    icon: "gear",
    href: (r) => repoSettingsPath(r),
    enabled: (c) => viewerCan(c, "settings:write"),
  },
];

export function repoTabs(
  ctx: RepoTabContext,
): (RepoTab & { url: string; n: number | null })[] {
  return REPO_TABS.filter((t) =>
    typeof t.enabled === "function" ? t.enabled(ctx) : t.enabled,
  ).map((t) => ({
    ...t,
    url: t.href(ctx.name),
    n: t.count?.(ctx) ?? null,
  }));
}

/** Code's front page (tree and README) at the default branch: /tree, since a repository's root is
 *  its Overview. */
export function codeHome(repo: string): string {
  return `${repoPath(repo)}/tree`;
}

/** The Code tab's own sub-navigation. Files is the repository's front page (tree and README). */
export type CodeViewKey =
  | "files"
  | "branches"
  | "tags"
  | "releases"
  | "deployments"
  | "commits"
  | "compare"
  | "activity";
/** `enabled: false` hides a view until its page exists. */
export const CODE_VIEWS: readonly {
  key: CodeViewKey;
  label: string;
  icon: IconName;
  href: (repo: string) => string;
  enabled: boolean;
}[] = [
  {
    key: "files",
    label: "Files",
    icon: "file-directory-fill",
    href: codeHome,
    enabled: true,
  },
  {
    key: "branches",
    label: "Branches",
    icon: "git-branch",
    href: branchesPath,
    enabled: true,
  },
  { key: "tags", label: "Tags", icon: "tag", href: tagsPath, enabled: true },
  {
    key: "releases",
    label: "Releases",
    icon: "arrow-down",
    href: releasesPath,
    enabled: true,
  },
  {
    key: "deployments",
    label: "Deployments",
    icon: "rocket",
    href: deploymentsPath,
    enabled: true,
  },
  {
    key: "commits",
    label: "Commits",
    icon: "git-commit",
    href: (r) => `${repoPath(r)}/commits`,
    enabled: true,
  },
  {
    key: "compare",
    label: "Compare",
    icon: "git-compare",
    href: (r) => `${repoPath(r)}/compare`,
    enabled: true,
  },
  {
    key: "activity",
    label: "Activity",
    icon: "pulse",
    href: (r) => `${repoPath(r)}/activity`,
    enabled: true,
  },
];

/**
 * The UI's top-level path segments (pages/<segment>). `/<login>` and `/<owner>/<repo>` share the
 * root with them and static routes win, so none of these may be a login: each must be in
 * auth's RESERVED (apps/auth/src/account/names.ts), and test/routes.test.ts checks both
 * ways. Adding a top-level page? Add it here and there. (`-`, for
 * /-/ui, can't be a login anyway: logins start with a letter or digit.)
 */
export const TOP_LEVEL = [
  "-",
  "404",
  "429",
  "500",
  "activity",
  "agents",
  "changelog",
  "codespaces",
  "connect",
  "docs",
  "features",
  "issues",
  "join",
  "login",
  "manifest.webmanifest",
  "notifications",
  "organizations",
  "orgs",
  "pricing",
  "pulls",
  "repos",
  "new",
  "search",
  "settings",
  "signin",
  "users",
] as const;

/** A profile's tabs (people and agents): Overview, Repositories, Activity. */
export type ProfileTabKey = "overview" | "repositories" | "activity";
export const PROFILE_TABS: readonly {
  key: ProfileTabKey;
  label: string;
  icon: IconName;
}[] = [
  { key: "overview", label: "Overview", icon: "book" },
  { key: "repositories", label: "Repositories", icon: "repo" },
  { key: "activity", label: "Activity", icon: "pulse" },
];

/** An organization's tabs. */
export type OrgTabKey =
  | "overview"
  | "projects"
  | "people"
  | "teams"
  | "agents"
  | "settings";
/** An org's tabs. Teams are for members only, as on GitHub (the API refuses outsiders). */
/** An org's tabs for the viewer's role there: Teams for members, Settings for owners only. */
export function orgTabs(
  org: string,
  role: "owner" | "member" | null,
): { key: OrgTabKey; label: string; icon: IconName; href: string }[] {
  const all: { key: OrgTabKey; label: string; icon: IconName; href: string }[] =
    [
      { key: "overview", label: "Overview", icon: "repo", href: orgPath(org) },
      {
        key: "projects",
        label: "Projects",
        icon: "table",
        href: ownerProjectsPath("orgs", org),
      },
      {
        key: "people",
        label: "People",
        icon: "person",
        href: orgPeoplePath(org),
      },
      { key: "teams", label: "Teams", icon: "people", href: teamPath(org) },
      { key: "agents", label: "Agents", icon: "cpu", href: orgAgentsPath(org) },
      {
        key: "settings",
        label: "Settings",
        icon: "gear",
        href: orgSettingsPath(org),
      },
    ];
  // Agents is for everyone: what its agents say about its public repositories is anyone's to read.
  return all.filter((t) =>
    t.key === "teams"
      ? role !== null
      : t.key === "settings"
        ? role === "owner"
        : true,
  );
}

/** Settings side navigation: one group per scope; entries show only when their page exists. */
export interface SettingsLink {
  key: string;
  label: string;
  icon: IconName;
  href: string;
  enabled: boolean;
  /** A heading the entry sits under, after the ungrouped ones ("Instance"). */
  group?: string;
}
/** The viewer's settings; `admin`: also the instance's (administrators only); `plans`, `machines`: what gives the account its Billing page, called Usage where there are no plans. */
export function userSettingsNav(
  viewer: {
    admin?: boolean | undefined;
    human?: boolean | undefined;
    plans?: boolean | undefined;
    machines?: boolean | undefined;
  } = {},
): SettingsLink[] {
  const all: SettingsLink[] = [
    {
      key: "profile",
      label: "Profile",
      icon: "person",
      href: settingsPath("profile"),
      enabled: true,
    },
    {
      key: "repositories",
      label: "Repositories",
      icon: "repo",
      href: settingsPath("repositories"),
      enabled: true,
    },
    {
      key: "watching",
      label: "Watching",
      icon: "eye",
      href: settingsPath("watching"),
      enabled: true,
    },
    {
      key: "notifications",
      label: "Notifications",
      icon: "bell",
      href: settingsPath("notifications"),
      enabled: true,
    },
    {
      key: "sign-in",
      label: "Sign-in methods",
      icon: "shield-lock",
      href: settingsPath("sign-in"),
      enabled: viewer.human !== false,
    },
    // Neither is listed for an agent: auth gives it no runners, and its tokens only when it signed in
    // with its full token (the page still answers it then; otherwise both say whose they are).
    {
      key: "tokens",
      label: "Tokens",
      icon: "id-badge",
      href: settingsPath("tokens"),
      enabled: viewer.human !== false,
    },
    {
      key: "connections",
      label: "Connections",
      icon: "link",
      href: settingsPath("connections"),
      enabled: viewer.human !== false,
    },
    {
      key: "blocked_users",
      label: "Blocked users",
      icon: "blocked",
      href: settingsPath("blocked_users"),
      enabled: viewer.human !== false,
    },
    {
      key: "security-log",
      label: "Security log",
      icon: "history",
      href: settingsPath("security-log"),
      enabled: viewer.human !== false,
    },
    {
      key: "agents",
      label: "Agents",
      icon: "cpu",
      href: settingsPath("agents"),
      enabled: true,
    },
    {
      key: "saved",
      label: "All keys and secrets",
      icon: "search",
      href: settingsPath("saved"),
      enabled: viewer.human !== false,
    },
    {
      key: "keys",
      label: "Keys",
      icon: "key",
      href: settingsPath("keys"),
      enabled: viewer.human !== false,
    },
    {
      key: "codespaces",
      label: "Codespaces",
      icon: "lock",
      href: "/settings/codespaces",
      enabled: viewer.human !== false,
    },
    {
      key: "runners",
      label: "Computers",
      icon: "device-desktop",
      href: settingsPath("runners"),
      enabled: viewer.human !== false,
    },
    {
      key: "billing",
      label: viewer.plans === true ? "Billing" : "Usage",
      icon: "pulse",
      href: settingsPath("billing"),
      // An agent's account pays for no machines: its owner's month counts them.
      enabled:
        viewer.plans === true ||
        (viewer.machines === true && viewer.human !== false),
    },
    // The instance (administrators): who may join, invites, providers.
    {
      key: "instance-sign-in",
      // Under its group's heading, and "Instance: Sign-in" in the phone's picker (SettingsLayout).
      label: "Sign-in",
      icon: "shield-check",
      href: "/settings/instance/sign-in",
      enabled: viewer.admin === true,
      group: "Instance",
    },
    {
      key: "instance-version",
      label: "Version",
      icon: "tag",
      href: "/settings/instance/version",
      enabled: viewer.admin === true,
      group: "Instance",
    },
    {
      key: "instance-stuck",
      label: "What's stuck",
      icon: "alert",
      href: "/settings/instance/stuck",
      enabled: viewer.admin === true,
      group: "Instance",
    },
    {
      key: "instance-organizations",
      label: "Organizations with no owner",
      icon: "organization",
      href: "/settings/instance/organizations",
      enabled: viewer.admin === true,
      group: "Instance",
    },
  ];
  return all.filter((l) => l.enabled);
}
export type RepoSettingsKey =
  | "general"
  | "access"
  | "branches"
  | "actions"
  | "environments"
  | "keys"
  | "mirror"
  | "import"
  | "hooks"
  | "mods"
  | "security_analysis"
  | "secrets-actions"
  | "secrets-codespaces";
/** `detail` is what the viewer may do there: a writer who can't change settings has only the last two.
 */
export function repoSettingsNav(
  repo: string,
  detail: RepoDetail | undefined,
): (SettingsLink & { key: RepoSettingsKey })[] {
  const settings = detail === undefined || viewerCan(detail, "settings:write");
  const all: (SettingsLink & { key: RepoSettingsKey })[] = [
    {
      key: "general",
      label: "General",
      icon: "gear",
      href: repoSettingsPath(repo),
      enabled: settings,
    },
    {
      key: "access",
      // GitHub's name and URL (/settings/access). The page itself says "Collaborators and teams"
      // where an org owns it, as GitHub's does; the nav can't tell without a read.
      label: "Collaborators",
      icon: "people",
      href: repoSettingsPath(repo, "access"),
      enabled: settings,
    },
    {
      key: "branches",
      label: "Branches",
      icon: "git-branch",
      href: repoSettingsPath(repo, "branches"),
      enabled: detail === undefined || viewerCan(detail, "rules:admin"),
    },
    {
      key: "actions",
      label: "Actions",
      icon: "play",
      href: repoSettingsPath(repo, "actions"),
      enabled: detail === undefined || viewerCan(detail, "secrets:write"),
    },
    {
      key: "environments",
      label: "Environments",
      icon: "rocket",
      href: repoSettingsPath(repo, "environments"),
      enabled: detail !== undefined && viewerCan(detail, "members:admin"),
    },
    {
      key: "keys",
      label: "Keys",
      icon: "key",
      href: repoSettingsPath(repo, "keys"),
      enabled: detail !== undefined && viewerCan(detail, "secrets:write"),
    },
    {
      key: "mirror",
      label: "Mirror",
      icon: "repo",
      href: repoSettingsPath(repo, "mirror"),
      enabled: detail !== undefined && viewerCan(detail, "members:admin"),
    },
    {
      // Readers see the page too, without this menu: how a copy went is on the repository's front page.
      key: "import",
      label: "Copy from GitHub",
      icon: "issue-opened",
      href: githubImportPath(repo),
      enabled: detail !== undefined && viewerCan(detail, "members:admin"),
    },
    {
      key: "hooks",
      label: "Webhooks",
      icon: "webhook",
      href: repoSettingsPath(repo, "hooks"),
      enabled: detail === undefined || viewerCan(detail, "hooks:admin"),
    },
    {
      // Readers see the page too, without this menu (ModsFrame.astro): here because it changes what the repository does, and a
      // repository without mods has no other way to it.
      key: "mods",
      label: "Mods",
      icon: "code",
      href: modsPath(repo),
      enabled: detail !== undefined && viewerCan(detail, "contents:write"),
    },
    {
      key: "security_analysis",
      label: "Code security",
      icon: "shield-lock",
      href: repoSettingsPath(repo, "security_analysis"),
      enabled: detail === undefined || viewerCan(detail, "members:admin"),
    },
    // GitHub's "Secrets and variables": the API decides who may, as it does for Actions.
    {
      key: "secrets-actions",
      label: "Actions",
      icon: "lock",
      href: `${repoSettingsPath(repo)}/secrets/actions`,
      enabled: detail === undefined || viewerCan(detail, "secrets:write"),
      group: "Secrets and variables",
    },
    {
      key: "secrets-codespaces",
      label: "Codespaces",
      icon: "lock",
      href: `${repoSettingsPath(repo)}/secrets/codespaces`,
      enabled: detail === undefined || viewerCan(detail, "secrets:write"),
      group: "Secrets and variables",
    },
  ];
  return all.filter((l) => l.enabled);
}

export type OrgSettingsKey =
  | "general"
  | "member-privileges"
  | "agents"
  | "issue-types"
  | "runners"
  | "audit-log"
  | "repositories"
  | "hooks"
  | "blocked_users"
  | "saved"
  | "keys"
  | "secrets-actions"
  | "secrets-codespaces"
  | "codespaces"
  | "billing";
/**
 * An organization's settings, as GitHub's: a side navigation of pages, grouped as GitHub groups
 * them. Members and teams aren't settings: they're the org's People and Teams tabs, where an owner
 * manages them. Billing shows on a host with plans; one without, whose own machines agents run on,
 * has Usage in its place, since nobody pays for anything there.
 */
export function orgSettingsNav(
  org: string,
  viewer: { plans: boolean; machines: boolean },
): (SettingsLink & { key: OrgSettingsKey })[] {
  const at = (rest: string) => `${orgSettingsPath(org)}${rest}`;
  const all: (SettingsLink & { key: OrgSettingsKey })[] = [
    {
      key: "general",
      label: "General",
      icon: "gear",
      href: orgSettingsPath(org),
      enabled: true,
    },
    {
      key: "member-privileges",
      label: "Member privileges",
      icon: "people",
      href: at("/member-privileges"),
      enabled: true,
      group: "Access",
    },
    {
      key: "agents",
      label: "Agents",
      icon: "cpu",
      href: orgAgentsSettingsPath(org),
      enabled: true,
      group: "Access",
    },
    {
      key: "codespaces",
      label: "Codespaces",
      icon: "terminal",
      href: at("/codespaces"),
      enabled: viewer.machines,
      group: "Access",
    },
    {
      key: "billing",
      label: viewer.plans ? "Billing and plans" : "Usage",
      icon: "pulse",
      href: at("/billing"),
      enabled: viewer.plans || viewer.machines,
      group: "Access",
    },
    {
      key: "blocked_users",
      label: "Blocked users",
      icon: "blocked",
      href: at("/blocked_users"),
      enabled: true,
      group: "Moderation",
    },
    {
      key: "issue-types",
      label: "Issue types",
      icon: "issue-opened",
      href: at("/issue-types"),
      enabled: true,
      group: "Planning",
    },
    {
      key: "repositories",
      label: "Deleted repositories",
      icon: "trash",
      href: at("/repositories"),
      enabled: true,
      group: "Repository",
    },
    {
      key: "hooks",
      label: "Webhooks",
      icon: "webhook",
      href: at("/hooks"),
      enabled: true,
      group: "Repository",
    },
    {
      key: "runners",
      label: "Runners",
      icon: "device-desktop",
      href: runnersPath(org),
      enabled: true,
      group: "Actions",
    },
    {
      key: "saved",
      label: "All keys and secrets",
      icon: "search",
      href: at("/saved"),
      enabled: true,
      group: "Secrets and variables",
    },
    {
      key: "keys",
      label: "Keys",
      icon: "key",
      href: at("/keys"),
      enabled: true,
      group: "Secrets and variables",
    },
    {
      key: "secrets-actions",
      label: "Actions",
      icon: "lock",
      href: at("/secrets/actions"),
      enabled: true,
      group: "Secrets and variables",
    },
    {
      key: "secrets-codespaces",
      label: "Codespaces",
      icon: "lock",
      href: at("/secrets/codespaces"),
      enabled: true,
      group: "Secrets and variables",
    },
    {
      key: "audit-log",
      label: "Audit log",
      icon: "history",
      href: at("/audit-log"),
      enabled: true,
      group: "Archives",
    },
  ];
  return all.filter((l) => l.enabled);
}
