// A quieted Worker's config: what its live version declared, and nothing else. ../quiet.ts copies it beside
// the live.json it writes, with the index.ts that has the live version's classes in place of this folder's. It names no hostname, route, schedule or queue: an uploaded version
// changes none of those.
import { readFileSync } from "node:fs";
import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import type { LiveVersion } from "../quiet.ts";
import * as entrypoint from "./index.ts" with { type: "cf-worker" };

const { name, containers, version } = JSON.parse(
  readFileSync(new URL("./live.json", import.meta.url), "utf8"),
) as {
  readonly name: string;
  readonly containers?: string | undefined;
  readonly version: LiveVersion;
};

// Pinned by digest, as they were live. A container application's other settings are its own, and stay.
const apps = new Map(
  (version.containers ?? []).map((c) => [
    c.class_name,
    defineContainer({
      name: c.name,
      schedulingPolicy: "durable-object",
      images: Object.fromEntries(
        Object.entries(c.images ?? {}).map(([key, reference]) => [
          key,
          { reference },
        ]),
      ),
    }),
  ]),
);

export default defineConfig({
  worker: {
    name,
    entrypoint,
    compatibilityDate: version.compatibility_date,
    compatibilityFlags: [...(version.compatibility_flags ?? [])],
    workersDev: false,
    previewUrls: false,
    // As every Worker's (config/worker-config.ts): never a request's headers.
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: false },
    },
    exports: Object.fromEntries(
      Object.entries(version.exports ?? {})
        .filter(([, e]) => e.type === "durable-object")
        .map(([c]) => {
          const container = apps.get(c);
          return [
            c,
            exports.durableObject(
              container === undefined
                ? { storage: "sqlite" }
                : { storage: "sqlite", container },
            ),
          ];
        }),
    ),
    env:
      containers === undefined
        ? {}
        : { Containers: bindings.worker({ worker: containers }) },
  },
  containers: [...apps.values()],
});
