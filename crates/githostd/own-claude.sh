# In a person's own codespace, Claude Code is theirs to update, as on their computer (githost/program#474). The
# image's belongs to root, so it couldn't update itself, and a codespace keeps its disk, so it would stay on that
# version for good. The image's becomes theirs, where Claude Code's own installer puts it, and is the only one:
# /usr/local/bin/claude leads to it, whatever a program's PATH.
set -e
# githost's images alone: a test's codespace may be somebody's computer.
[ -d /opt/githost/plugin ] || exit 0
at=/usr/local/bin/claude
image=$(readlink -f "$at")
case $image in
*/claude-code/bin/*) ;;
*) exit 0 ;;
esac
theirs=$HOME/.local/bin/claude
if [ ! -e "$theirs" ]; then
  versions=$HOME/.local/share/claude/versions
  version=$("$image" --version)
  version=${version%% *}
  mkdir -p "$versions" "${theirs%/*}"
  # Whole or not at all, should the codespace stop meanwhile.
  cp "$image" "$versions/.$version"
  chmod 0755 "$versions/.$version"
  mv -f "$versions/.$version" "$versions/$version"
  ln -sfn "$versions/$version" "$theirs"
fi
sudo -n ln -sfn "$theirs" "$at.new"
sudo -n mv -fT "$at.new" "$at"
sudo -n rm -rf "${image%/bin/*}"
# Has Claude Code note that this is how it's installed. The version is there already, so nothing is downloaded.
PATH=${theirs%/*}:$PATH "$theirs" install "$("$theirs" --version | cut -d' ' -f1)" >/dev/null 2>&1 || true
