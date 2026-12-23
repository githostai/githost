// What a newcomer works the window with (scripts/newcomer.ts copies it into their folder as `b.ts`): `node b.ts click 200 140`.
// The picture after each step is screen.png, beside this file.
import { readFileSync } from "node:fs";

const window = readFileSync(`${import.meta.dirname}/window`, "utf8");
const answer = await fetch(window, {
  method: "POST",
  body: JSON.stringify(process.argv.slice(2)),
});
console.log((await answer.text()).trim());
