// The Chrome a walk drives: the program's own browser where $PROGRAM_BROWSER names one, since a sandboxed
// session can't start Chrome itself (it can't make its socket directory), and a local Chrome otherwise.
import { chromium, type Browser } from "playwright-core";

export async function chrome(): Promise<Browser> {
  const endpoint = process.env.PROGRAM_BROWSER ?? "";
  return endpoint !== ""
    ? await chromium.connectOverCDP(endpoint, { timeout: 180_000 })
    : await chromium.launch({ channel: "chrome" });
}
