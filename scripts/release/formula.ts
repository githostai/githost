// The Homebrew formula for a release of the program people install to run agents on their computer:
//   node scripts/release/formula.ts <program> <version> <folder of archives>
// release.yml writes it beside the archives; a person copies it into the tap once the release is out.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Each kind of computer Homebrew tells apart, and the archive for it. */
const TARGETS = [
  { os: "macos", cpu: "arm", target: "aarch64-apple-darwin" },
  { os: "macos", cpu: "intel", target: "x86_64-apple-darwin" },
  { os: "linux", cpu: "arm", target: "aarch64-unknown-linux-musl" },
  { os: "linux", cpu: "intel", target: "x86_64-unknown-linux-musl" },
] as const;

export type Target = (typeof TARGETS)[number]["target"];

export function archive(
  program: string,
  version: string,
  target: Target,
): string {
  return `${program}-${version}-${target}.tar.gz`;
}

/** `base` is where the archives are: the release's downloads, unless a trial serves its own. */
export function formula(
  program: string,
  version: string,
  sums: Record<Target, string>,
  base = `https://github.com/githostai/githost/releases/download/runner-v${version}`,
): string {
  // Both end up inside a program Homebrew runs.
  if (!/^[a-z][a-z0-9-]*$/.test(program))
    throw new Error(`not a program's name: ${program}`);
  if (!/^\d+\.\d+\.\d+$/.test(version))
    throw new Error(`not a version, such as 1.2.3: ${version}`);
  const name = program
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");
  const on = (os: "macos" | "linux"): string =>
    TARGETS.filter((t) => t.os === os)
      .map((t) => {
        const sum = sums[t.target];
        if (!/^[0-9a-f]{64}$/.test(sum))
          throw new Error(`no SHA-256 for ${t.target}`);
        return `    on_${t.cpu} do
      url "${base}/${archive(program, version, t.target)}"
      sha256 "${sum}"
    end`;
      })
      .join("\n");
  return `class ${name} < Formula
  desc "Starts and wakes your githost agents on this computer"
  homepage "https://githost.ai"
  version "${version}"
  license "MIT"

  on_macos do
${on("macos")}
  end

  on_linux do
${on("linux")}

    # What Claude Code's sandbox runs on, which keeps each agent to its own files.
    depends_on "bubblewrap"
    depends_on "socat"
  end

  def install
    bin.install "${program}"
  end

  def caveats
    <<~EOS
      ${program} runs githost's agents on this computer, in Claude Code. Claude Code 2.1.348 or later
      has to be installed here, and signed in to your Claude account.
      If this computer isn't on githost yet, make a code at https://githost.ai/settings/runners, then
      in a terminal: ${program} join <code>
      Before brew uninstall, run ${program} leave: it takes this computer off githost and saves the
      agents' unpushed work.
    EOS
  end

  test do
    assert_equal "${program} #{version}", shell_output("#{bin}/${program} --version").strip
  end
end
`;
}

/** What a release changed for somebody who has an older one: the version that did, and a sentence saying what. */
export const MATTERS = /^ {2}# (mends|needed) (\d+\.\d+\.\d+): (\S.{0,199})$/;
/** The answer in a release's notes that leaves the last version's line standing. */
const SAME = { mends: "nothing", needed: "no" } as const;

/**
 * The formula and the notes as they're published, from the notes' first two lines, which say what matters to somebody
 * who has an older version (githost#1177):
 *
 *   Mends: <what an agent, or whoever asks it, would notice>   or   Mends: nothing
 *   Needed: <why nobody should stay on an older one>           or   Needed: no
 *
 * Both have to be answered, so it's decided for each release. githost reads them in the formula, under its version, as
 * `# mends 1.2.3: …` and `# needed 1.2.3: …`, and a line stands until a later release has its own: somebody two versions
 * behind is told of what the first of them mended. `last` is the formula people have now.
 */
export function mattering(
  draft: string,
  notes: string,
  version: string,
  last: string,
): { readonly formula: string; readonly body: string } {
  const [first = "", second = "", ...rest] = notes.split("\n");
  const line = (word: "mends" | "needed", from: string): string[] => {
    const says = word === "mends" ? "Mends: " : "Needed: ";
    const said = from.startsWith(says) ? from.slice(says.length).trim() : "";
    if (said === "")
      throw new Error(`the notes don't begin with "Mends: …" and "Needed: …"`);
    if (said === SAME[word])
      return last.split("\n").filter((l) => MATTERS.exec(l)?.[1] === word);
    const own = `  # ${word} ${version}: ${said}`;
    if (!MATTERS.test(own))
      throw new Error(`"${says}…" is over 200 characters: ${said}`);
    return [own];
  };
  const lines = [...line("mends", first), ...line("needed", second)];
  const under = `  version "${version}"\n`;
  if (draft.split(under).length !== 2)
    throw new Error(`the formula doesn't say version ${version} once`);
  return {
    formula: draft.replace(
      under,
      () => under + lines.map((l) => l + "\n").join(""),
    ),
    body: rest.join("\n").trimStart(),
  };
}

if (import.meta.main) {
  const [program, version, dir, base] = process.argv.slice(2);
  if (program === undefined || version === undefined || dir === undefined)
    throw new Error("formula.ts <program> <version> <folder of archives>");
  const sum = (target: Target): string =>
    createHash("sha256")
      .update(readFileSync(join(dir, archive(program, version, target))))
      .digest("hex");
  process.stdout.write(
    formula(
      program,
      version,
      {
        "aarch64-apple-darwin": sum("aarch64-apple-darwin"),
        "x86_64-apple-darwin": sum("x86_64-apple-darwin"),
        "aarch64-unknown-linux-musl": sum("aarch64-unknown-linux-musl"),
        "x86_64-unknown-linux-musl": sum("x86_64-unknown-linux-musl"),
      },
      base,
    ),
  );
}
