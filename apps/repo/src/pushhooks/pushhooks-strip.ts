// A mod's TypeScript to JavaScript (sucrase's typescript transform: types removed, `enum` lowered,
// ES modules kept), only on a push that registers one. Imported lazily (pushhooks-judge.ts), so
// no other request evaluates it. Not oxc in the engine: a strip that runs only on registering pushes isn't worth +63% on a
// clean engine build. A strip that fails names the line; the Loader then loads the result, so a
// bad strip refuses the registration too, never passes silently.
import { transform } from "sucrase";

export function strip(
  source: string,
  file: string,
): { code: string } | { error: string } {
  try {
    return {
      code: transform(source, {
        transforms: ["typescript"],
        filePath: file,
        disableESTransforms: true,
      }).code,
    };
  } catch (e) {
    // sucrase: "Error transforming triage.ts: <what> (line:column)" → "triage.ts:line:column: <what>".
    const m = (e as Error).message.replace(/^Error transforming [^:]*: /, "");
    const at = /^(.*) \((\d+):(\d+)\)$/.exec(m);
    return {
      error:
        at === null ? `${file}: ${m}` : `${file}:${at[2]}:${at[3]}: ${at[1]}`,
    };
  }
}
