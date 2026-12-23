#!/bin/sh
# Installs git-lfs $1 from its own release, checked by the SHA-256 that release was signed with, for every git here.
set -eu
arch="$(dpkg --print-architecture)"
case "$1 $arch" in
  "3.8.1 amd64") sha=e72cf723a4a660438862282e8aecf3885fc8123e88bfcad534cf6b941a354b75 ;;
  "3.8.1 arm64") sha=67895dd77b63329796bc5efdd47b57f218e1f7b98717ebaf936a8238dbcaec0f ;;
  *) echo "no SHA-256 here for git-lfs $1 on $arch" >&2; exit 1 ;;
esac
at="$(mktemp -d)"
curl -fsSL -o "$at/git-lfs.tar.gz" \
  "https://github.com/git-lfs/git-lfs/releases/download/v$1/git-lfs-linux-$arch-v$1.tar.gz"
echo "$sha  $at/git-lfs.tar.gz" | sha256sum -c -
tar -xzf "$at/git-lfs.tar.gz" -C "$at" "git-lfs-$1/git-lfs"
install -m 0755 "$at/git-lfs-$1/git-lfs" /usr/local/bin/git-lfs
rm -r "$at"
git lfs install --system --skip-repo
git lfs version
