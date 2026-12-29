// The action table: what each action
// needs, as a role and as a token's fine-grained permissions.

export type Role = "read" | "triage" | "write" | "maintain" | "admin";

export const ROLES: readonly Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];

export const rank = (r: Role | null | undefined): number =>
  r === null || r === undefined ? 0 : ROLES.indexOf(r) + 1;

export const maxRole = (a: Role | null, b: Role | null): Role | null =>
  rank(b) > rank(a) ? b : a;

export const isRole = (v: unknown): v is Role =>
  typeof v === "string" && (ROLES as readonly string[]).includes(v);

export interface ActionRule {
  /** What it is, in plain words, for refusals: "<does> needs the <min> role (you have <role>)". */
  does: string;
  /** The least role that may do it. */
  min: Role;
  /** Fine-grained token permissions it needs ([name, level]); empty: any token on the repo. */
  token: [string, "read" | "write"][];
  /** Another set that does as well as `token`. A refusal names `token`'s, and its header both. */
  or?: [string, "read" | "write"][];
  /** Needs a ref, checked against ref patterns (and, for direct writes, protection). */
  ref?: "write" | "merge" | "scope";
}

export const ACTIONS = {
  "metadata:read": { does: "seeing this repository", min: "read", token: [] },
  "contents:read": {
    does: "reading this repository's code",
    min: "read",
    token: [["contents", "read"]],
  },
  "contents:write": {
    does: "pushing to this repository",
    min: "write",
    token: [["contents", "write"]],
    ref: "write",
  },
  "issues:read": {
    does: "reading issues",
    min: "read",
    token: [["issues", "read"]],
  },
  "issues:write": {
    does: "opening or commenting on issues",
    min: "read",
    token: [["issues", "write"]],
  },
  "issues:triage": {
    does: "triaging issues (labels, assignees, closing others')",
    min: "triage",
    token: [["issues", "write"]],
  },
  "pulls:read": {
    does: "reading pull requests",
    min: "read",
    token: [["pull_requests", "read"]],
  },
  "pulls:write": {
    does: "opening or commenting on pull requests",
    min: "read",
    token: [["pull_requests", "write"]],
  },
  // What's said on a pull request, and its labels and lock: either permission, as on GitHub (githost#1105).
  // Only what answers nothing of the pull request itself, since `issues` alone doesn't read one.
  "pulls:comment": {
    does: "commenting on pull requests",
    min: "read",
    token: [["pull_requests", "write"]],
    or: [["issues", "write"]],
  },
  "pulls:label": {
    does: "labeling or locking pull requests",
    min: "triage",
    token: [["pull_requests", "write"]],
    or: [["issues", "write"]],
  },
  "pulls:triage": {
    does: "triaging pull requests",
    min: "triage",
    token: [["pull_requests", "write"]],
  },
  // The repository's labels and milestones belong to issues and pull requests alike (githost#1102).
  "labels:read": {
    does: "reading labels and milestones",
    min: "read",
    token: [["issues", "read"]],
    or: [["pull_requests", "read"]],
  },
  "labels:triage": {
    does: "changing labels and milestones",
    min: "triage",
    token: [["issues", "write"]],
    or: [["pull_requests", "write"]],
  },
  // Anyone who may comment may give a verdict; whether it counts toward a merge is its giver's role's to
  // say (merge-reviewers.ts). A ref, when given (the target branch), must be inside the subject's ref patterns.
  "pulls:judge": {
    does: "approving pull requests or requesting changes",
    min: "read",
    token: [["pull_requests", "write"]],
    ref: "scope",
  },
  // Settling another's verdict: dismissing a review, or applying a proposal's suggestions.
  "pulls:review": {
    does: "dismissing reviews or applying their suggestions",
    min: "write",
    token: [["pull_requests", "write"]],
    ref: "scope",
  },
  "pulls:merge": {
    does: "merging pull requests",
    min: "write",
    token: [
      ["contents", "write"],
      ["pull_requests", "write"],
    ],
    ref: "merge",
  },
  "checks:read": {
    does: "reading checks",
    min: "read",
    token: [["checks", "read"]],
  },
  "checks:write": {
    does: "reporting checks",
    min: "write",
    token: [["checks", "write"]],
  },
  "actions:read": {
    does: "reading workflow runs",
    min: "read",
    token: [["actions", "read"]],
  },
  // A watch on a build: its page asks for actions, and the line that answers it for checks.
  "builds:watch": {
    does: "watching builds",
    min: "read",
    token: [
      ["actions", "read"],
      ["checks", "read"],
    ],
  },
  "actions:write": {
    does: "running or canceling workflows",
    min: "write",
    token: [["actions", "write"]],
  },
  "secrets:write": {
    does: "managing secrets",
    min: "write",
    token: [["secrets", "write"]],
  },
  // As GitHub's REST documents: only a repository's admins set or delete its Codespaces secrets. Its writers list them.
  "codespaces-secrets:admin": {
    does: "setting or deleting a repository's Codespaces secrets",
    min: "admin",
    token: [["secrets", "write"]],
  },
  // githost's own: the origins are what keeps a changed mod, which any writer can land, from sending
  // a secret somewhere new. Its writers list the grants and take one back, which only narrows (githost#733).
  "mods-secrets:admin": {
    does: "choosing which secrets a repository's mods may send, and where",
    min: "admin",
    token: [["secrets", "write"]],
  },
  // GitHub asks for a role here, not only sight of a public repository: the routes check `inside`.
  "variables:read": {
    does: "reading Actions variables",
    min: "read",
    token: [["variables", "read"]],
  },
  "variables:write": {
    does: "managing Actions variables",
    min: "write",
    token: [["variables", "write"]],
  },
  "deployments:read": {
    does: "reading deployments",
    min: "read",
    token: [["deployments", "read"]],
  },
  "deployments:write": {
    does: "deploying or reporting a deployment's status",
    min: "write",
    token: [["deployments", "write"]],
  },
  // An environment's reviewer, whatever their role: its rules name them (ci-reviews-ops.ts).
  "deployments:review": {
    does: "approving a deployment",
    min: "read",
    token: [["deployments", "write"]],
  },
  "hooks:admin": {
    does: "managing webhooks",
    min: "admin",
    token: [["repository_hooks", "write"]],
  },
  "settings:write": {
    does: "changing this repository's settings",
    min: "maintain",
    token: [["administration", "write"]],
  },
  // GitHub's: only an admin manages branch protection and rulesets; maintain can't.
  "rules:admin": {
    does: "changing branch protection or rulesets",
    min: "admin",
    token: [["administration", "write"]],
  },
  "members:admin": {
    does: "administering this repository (its settings, access or deletion)",
    min: "admin",
    token: [["administration", "write"]],
  },
} as const satisfies Record<string, ActionRule>;

export type Action = keyof typeof ACTIONS;

export const isAction = (v: unknown): v is Action =>
  typeof v === "string" && Object.hasOwn(ACTIONS, v);

/** Fine-grained permission names a token may carry (GitHub's names). */
export const TOKEN_PERMISSIONS = [
  "contents",
  "issues",
  "pull_requests",
  "checks",
  "actions",
  "secrets",
  "variables",
  "repository_hooks",
  "administration",
  "metadata",
  "workflows",
  "deployments",
] as const;
