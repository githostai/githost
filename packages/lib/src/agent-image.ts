// What an agent's container runs: chosen by whoever starts the agent (start_agent's `image`), or by
// the devcontainer.json of the repository it works in (devcontainer.ts BASE_IMAGES), kept with its
// container's runner so a wake starts the same one, and passed to Cloudflare as the start's named image
// (apps/engine container-domain.ts). Everyone's is `standard`; `web` adds WebKit, Safari's engine, for
// agents that judge pages in it. WebKit's libraries cost every cold start tens of seconds, so only an
// agent that needs it pays for it (the wiki's What-we-learned-about-Cloudflare-Containers). The
// `devcontainers/…` images are Microsoft's devcontainer bases with githost's layer added (githostd's
// Dockerfile, `devcontainer` stage), run as the base's own user, `vscode`.

const AGENT_IMAGES = [
  "standard",
  "web",
  "devcontainers/base",
  "devcontainers/typescript-node",
  "devcontainers/python",
  "devcontainers/rust",
  "devcontainers/go",
] as const;

type AgentImage = (typeof AGENT_IMAGES)[number];

/** What an agent's container runs when nobody asked for an image. */
const DEFAULT_AGENT_IMAGE: AgentImage = "standard";

/** Each image in words, for whoever chooses one. */
const AGENT_IMAGE_WORDS: Readonly<Record<AgentImage, string>> = {
  standard:
    "Claude Code, git, gh, Node, Python, Rust, pnpm and a headless Chrome",
  web: "the standard image and WebKit (Safari's engine), for judging pages; its containers start more slowly",
  "devcontainers/base":
    "Microsoft's devcontainer base (Debian) with Claude Code, git and gh, as a codespace has it",
  "devcontainers/typescript-node":
    "Microsoft's devcontainer TypeScript and Node image, with Claude Code, git and gh",
  "devcontainers/python":
    "Microsoft's devcontainer Python image, with Claude Code, git and gh",
  "devcontainers/rust":
    "Microsoft's devcontainer Rust image, with Claude Code, git and gh",
  "devcontainers/go":
    "Microsoft's devcontainer Go image, with Claude Code, git and gh",
};

/** The named image each is, among the engine's AgentContainer images (apps/engine resources.ts). */
const AGENT_IMAGE_KEYS: Readonly<Record<AgentImage, string>> = {
  standard: "agent",
  web: "agent-web",
  "devcontainers/base": "dc-base",
  "devcontainers/typescript-node": "dc-typescript-node",
  "devcontainers/python": "dc-python",
  "devcontainers/rust": "dc-rust",
  "devcontainers/go": "dc-go",
};

const isAgentImage = (v: unknown): v is AgentImage =>
  typeof v === "string" && (AGENT_IMAGES as readonly string[]).includes(v);

/** The images in words, as a refusal or a tool's description gives them. */
const agentImagesSaid = (): string =>
  AGENT_IMAGES.map((s) => `"${s}" (${AGENT_IMAGE_WORDS[s]})`).join(", ");

export type { AgentImage };
export {
  AGENT_IMAGES,
  AGENT_IMAGE_KEYS,
  AGENT_IMAGE_WORDS,
  DEFAULT_AGENT_IMAGE,
  agentImagesSaid,
  isAgentImage,
};
