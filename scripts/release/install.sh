#!/bin/sh
# Installs githost-runner on Linux or a Mac without Homebrew, for this account only, with no administrator:
#
#   curl -fsSL https://raw.githubusercontent.com/githostai/githost/main/scripts/release/install.sh | sh
#
# It takes the newest githost-runner release from github.com/githostai/githost, checks the archive against
# the release's SHA256SUMS, and puts githost-runner in ~/.local/bin, where Claude Code's own installer puts
# claude. Nothing else is written. Run again, it installs the newest over what's there, even while
# githost-runner runs: the running one sees the new version and goes on with it. To take it away, run
# `githost-runner leave`, then delete ~/.local/bin/githost-runner.
#
# GITHOST_RUNNER_VERSION=0.1.0 installs that version instead of the newest.
# GITHOST_RUNNER_FROM=<a folder holding the archives and SHA256SUMS> installs from there instead, with
# GITHOST_RUNNER_VERSION saying which (release.yml's trial installs what it built this way).
#
# It's a shell script, not TypeScript as githost's other scripts are, because every Linux and Mac has a shell.

set -eu

program=githost-runner
repo=githostai/githost

stop() {
  printf '%s\n' "$*" >&2
  exit 1
}

fetch() { # url, file
  curl -fsSL --retry 3 -o "$2" "$1" || stop "Couldn't download $1. Nothing was installed."
}

sum() {
  if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}

target() {
  case "$(uname -s)" in
    Linux) system=unknown-linux-musl ;;
    Darwin) system=apple-darwin ;;
    *) stop "This installs $program on Linux or a Mac. On Windows, use install.ps1 in PowerShell." ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64)
      # A shell running under Rosetta says x86_64 on Apple silicon.
      if [ "$(sysctl -n sysctl.proc_translated 2> /dev/null || echo 0)" = 1 ]; then echo "aarch64-$system"; else echo "x86_64-$system"; fi
      ;;
    aarch64 | arm64) echo "aarch64-$system" ;;
    *) stop "$program is built for x86-64 and 64-bit Arm, and this computer is $(uname -m)." ;;
  esac
}

# The newest, as Homebrew's formula names it. GitHub's API would say too, but answers an address only 60 times an hour,
# and everyone in an office or on a VPN may share one.
newest() {
  fetch "https://raw.githubusercontent.com/githostai/homebrew-tap/HEAD/Formula/$program.rb" "$work/formula"
  sed -n 's/^ *version "\([0-9][0-9.]*\)"$/\1/p' "$work/formula" | head -n 1
}

# All of it in one function, called on the last line, so a download cut short runs nothing.
main() {
  for needs in curl tar; do
    command -v "$needs" > /dev/null || stop "This needs $needs, which isn't on this computer."
  done
  folder="$HOME/.local/bin"
  exe="$folder/$program"
  have="$(command -v "$program" || true)"
  if [ -n "$have" ] && [ "$have" != "$exe" ]; then
    stop "$program is already installed, at $have. To update it, use what installed it, such as \`brew upgrade $program\`."
  fi

  kind="$(target)"
  work="$(mktemp -d "${TMPDIR:-/tmp}/$program.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  trap 'exit 1' HUP INT TERM

  version="${GITHOST_RUNNER_VERSION:-}"
  if [ -n "${GITHOST_RUNNER_FROM:-}" ]; then
    [ -n "$version" ] || stop "GITHOST_RUNNER_FROM needs GITHOST_RUNNER_VERSION."
    from="file://$(cd "$GITHOST_RUNNER_FROM" && pwd)"
  else
    [ -n "$version" ] || version="$(newest)"
    [ -n "$version" ] || stop "Couldn't tell which $program is the newest. Nothing was installed."
    from="https://github.com/$repo/releases/download/runner-v$version"
  fi

  archive="$program-$version-$kind.tar.gz"
  echo "Downloading $program $version for $kind"
  fetch "$from/$archive" "$work/$archive"
  fetch "$from/SHA256SUMS" "$work/SHA256SUMS"
  want="$(awk -v name="$archive" '$2 == name || $2 == "*" name { print $1 }' "$work/SHA256SUMS")"
  [ -n "$want" ] && [ "$want" = "$(sum "$work/$archive")" ] ||
    stop "$archive doesn't match its sum in SHA256SUMS. Nothing was installed."

  mkdir "$work/unpacked"
  tar -xzf "$work/$archive" -C "$work/unpacked"
  found="$(find "$work/unpacked" -type f -name "$program" | head -n 1)"
  [ -n "$found" ] || stop "$archive has no $program in it. Nothing was installed."
  mkdir -p "$folder"
  # Written beside the old one and moved over it: whatever runs the old one keeps it, and nothing finds half a file.
  cp "$found" "$exe.new"
  chmod 755 "$exe.new"
  mv -f "$exe.new" "$exe"

  said="$("$exe" --version)" || stop "$exe was installed, and doesn't run on this computer."
  echo "Installed $said in ~/.local/bin"
  case ":$PATH:" in
    *":$folder:"*) echo "Next: $program join" ;;
    *)
      echo "~/.local/bin isn't on your PATH, so run it as ~/.local/bin/$program, or add this to your shell's settings:"
      echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
      ;;
  esac
}

main "$@"
