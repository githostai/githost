// A setup file for a Workers-pool suite run with GITHOST_ROW_METER=1: the row meter (lib row-meter.ts)
// leaves each invocation's count as a `rows` trace span, which a counting serve collects and nothing
// in the pool does. Here each span's attributes are kept instead, and printed after each file as one
// `ROWS ` line of JSON, which tests/system/rows-from-units.ts reads into what each use would declare.
// So a package's own tests measure the routes and messages no system suite reaches.
import { tracing } from "cloudflare:workers";
import { afterAll } from "vitest";

type Attributes = Record<string, string | number | boolean>;

const kept: Attributes[] = [];
const enterSpan = tracing.enterSpan.bind(tracing);

Object.defineProperty(tracing, "enterSpan", {
  configurable: true,
  value: (
    name: string,
    fn: (span: {
      setAttribute: (key: string, value: never) => void;
    }) => unknown,
  ): unknown => {
    if (name !== "rows") return enterSpan(name, fn);
    const attributes: Attributes = {};
    const result = fn({
      setAttribute: (key: string, value: string | number | boolean) => {
        attributes[key] = value;
      },
    });
    kept.push(attributes);
    return result;
  },
});

afterAll(() => {
  if (kept.length > 0) console.log("ROWS " + JSON.stringify(kept));
  kept.length = 0;
});
