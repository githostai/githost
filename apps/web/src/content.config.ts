// The documentation (/docs): githost's own docs/ folder at the repository root, the Markdown people
// and agents also read in the file view, and ARCHITECTURE.md, which stays at the root, where
// people look for it. lib/docs/ builds the pages; lib/docs/loader.ts says why it isn't
// Astro's glob loader.
import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";
import { fileURLToPath } from "node:url";
import { docsLoader, markdownFiles } from "./lib/docs/loader";

const root = fileURLToPath(new URL("../../..", import.meta.url));

const docs = defineCollection({
  loader: docsLoader({
    root,
    // docs/API.md lists where old API sections went, for the file view only.
    files: () => [
      ...markdownFiles(root, "docs", ["shots"]).filter(
        (f) => f !== "docs/API.md",
      ),
      "ARCHITECTURE.md",
    ],
    // A page's id is its path under docs/ without `.md`, `index` naming its folder.
    id: (f) => {
      if (f === "ARCHITECTURE.md") return "contributing/architecture";
      const id = f
        .replace(/^docs\//, "")
        .replace(/\.md$/, "")
        .replace(/(^|\/)index$/, "");
      return id !== "" ? id : "index";
    },
    defaults: (f) =>
      f === "ARCHITECTURE.md"
        ? {
            title: "Architecture",
            description:
              "How githost works: its nine Workers, who owns which data, how a push, a clone, a CI run and a notification travel, and what runs in a Container.",
            order: 1,
          }
        : {},
  }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    /** Position within its folder (the folder's index is first). */
    order: z.number().default(100),
  }),
});

// The mods a repository is offered (githost#881): what its card says of each, then the whole register.ts, in one
// `ts` block. apps/hooks/test/mods.test.ts types each, and tests/system/hooks.test.ts tries each on githost.
const mods = defineCollection({
  loader: glob({ pattern: "*.md", base: "./src/content/mods" }),
  schema: z.object({
    title: z.string(),
    /** What it does, in a sentence. */
    does: z.string(),
    /** What it writes, starts or refuses, and how often. */
    writes: z.string(),
    /** When not to add it. */
    skip: z.string(),
    order: z.number().int().positive(),
  }),
});

// The changelog (/changelog): one Markdown file per change a person or an agent would notice, named
// <yyyy-mm-dd>-<slug>.md. lib/changelog.ts derives the days, their numbers and the totals.
const changelog = defineCollection({
  loader: glob({ pattern: "*.md", base: "./src/content/changelog" }),
  schema: z.object({
    title: z.string(),
    /** The day it became usable on main. */
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    /** Its place within its day, 1 the newest. */
    order: z.number().int().positive(),
    /** When this entry was written, UTC, and never changed after. "Since you last looked" counts by it: an
     * entry can join a day already read, and renumbering a day moves `order`. `date -u +%FT%TZ` says it. */
    added: z.iso.datetime(),
    docs: z.object({ href: z.string(), label: z.string() }).optional(),
    /** A picture in assets/cuts/, by its name (components/Cut.astro). */
    shot: z
      .object({
        name: z.string().regex(/^[a-z0-9-]+$/),
        alt: z.string().min(1),
      })
      .optional(),
  }),
});

export const collections = { mods, docs, changelog };
