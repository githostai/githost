#!/bin/sh
# git's sign-in inside a project's own machine, in the agents' image itself (devcontainer_up.rs, githost/githost#1191):
# its commands have it, and nothing keeps it. scripts/codespace.ts runs this in that image, with Docker allowed.
set -eu
say() { printf '== %s\n' "$*"; }
fail() { printf 'FAILED: %s\n' "$*" >&2; exit 1; }

# A stand-in for githost: its address, and the sign-in this machine's git has for it.
export GITHOST_URL=https://githost.test
secret=made-up-sign-in-9f2c
sent=$(printf 'agent:%s' "$secret" | base64 -w0)
git config --global credential.https://githost.test.helper \
  '!f() { [ "$1" != get ] || printf "username=agent\npassword=%s\n" "$(cat /dev/shm/sign-in)"; }; f'
printf %s "$secret" > /dev/shm/sign-in
git config --global user.email agent@x.example
git config --global user.name agent
git config --global init.defaultBranch main

up=$HOME/up w=$HOME/shop
mkdir -p "$up/.devcontainer" "$HOME/.githost-runner/codespaces"
cd "$up"
cat > .devcontainer/Dockerfile <<'D'
FROM alpine:3
RUN apk add --no-cache git
RUN env > /build-env
D
cat > .devcontainer/compose.yml <<'D'
services:
  app: { build: ., command: sleep infinity, volumes: ["../..:/all"] }
  other: { image: "alpine:3", command: sleep infinity }
D
cat > .devcontainer/devcontainer.json <<'D'
{ "dockerComposeFile": "compose.yml", "service": "app", "workspaceFolder": "/all/shop",
  "postCreateCommand": "git config --get-urlmatch http.extraheader https://githost.test/o/r > seen.txt; git config --get-urlmatch http.extraheader https://github.com/o/r > elsewhere.txt; echo and 2 is still 2" }
D
printf 'seen.txt\nelsewhere.txt\n' > .gitignore
git init -q . && git add -A && git commit -qm one
git clone -q "$up" "$w"
kept() {
  printf '{"workspace":"%s","config":{"path":".devcontainer/devcontainer.json","unasked":%s}}' "$w" "$1" \
    > "$HOME/.githost-runner/codespaces/o~a.json"
}
start() {
  rm -f "$w/seen.txt"
  devcontainer up --remove-existing-container --workspace-folder "$w" > /tmp/up.log 2>&1 || { cat /tmp/up.log; fail "up"; }
}
# Nothing the machine is made of, nor what was said as it was made, has the sign-in as it's sent or as it is.
nowhere() {
  for s in "$sent" "$secret"; do
    ! grep -qF "$s" /tmp/up.log || fail "in the CLI's log"
    ! docker ps -aq | xargs docker inspect | grep -qF "$s" || fail "in a container's settings"
    ! docker images -aq | sort -u | xargs docker inspect | grep -qF "$s" || fail "in an image's settings"
    ! docker images -q | sort -u | xargs -n1 docker history --no-trunc | grep -qF "$s" || fail "in an image's history"
    for c in $(docker ps -q); do
      ! docker export "$c" | grep -qaF "$s" || fail "in a container's files"
      ! docker exec "$c" env | grep -qF "$s" || fail "in what a container's own processes are given"
    done
    ! grep -rqsF "$s" /tmp "$HOME" "$w/.git" --exclude=seen.txt --exclude=devcontainer-image.sh || fail "in a file on the machine"
  done
}

say "the repository's own: its commands have it, and nothing keeps it"
kept true
start
grep -qF "$sent" "$w/seen.txt" || { cat /tmp/up.log; fail "its commands have no sign-in"; }
[ ! -s "$w/elsewhere.txt" ] || fail "it's sent somewhere else"
grep -q 'and 2 is still 2' /tmp/up.log || fail "something else is blanked in the log"
nowhere
rm "$w/seen.txt"

say "exec: only when asked"
see='git config --get-urlmatch http.extraheader https://githost.test/o/r'
[ -z "$(devcontainer exec --workspace-folder "$w" $see 2> /dev/null || true)" ] || fail "exec had it unasked"
devcontainer exec --githost-git --workspace-folder "$w" $see | grep -qF "$sent" || fail "exec asked, and had none"
nowhere

say "a stranger's, though somebody said to run it: it makes its containers, and leaves something in them"
kept false
start
[ ! -s "$w/seen.txt" ] || fail "a stranger's had it"
grep -q "isn't signed in to githost inside" /tmp/up.log || fail "nothing said why"
theirs=$(docker ps -q --no-trunc | sort)

say "back to its own files: those containers still get none"
kept true
[ -z "$(devcontainer exec --githost-git --workspace-folder "$w" $see 2> /tmp/why || true)" ] || fail "exec gave it to a stranger's container"
grep -q -- --remove-existing-container /tmp/why || fail "nothing said how to go on"
rm -f "$w/seen.txt"
devcontainer up --workspace-folder "$w" > /tmp/up.log 2>&1 || { cat /tmp/up.log; fail "up again"; }
[ ! -s "$w/seen.txt" ] || fail "up gave it to a stranger's container"
start
grep -qF "$sent" "$w/seen.txt" || { cat /tmp/up.log; fail "a new one has none"; }
for c in $theirs; do ! docker ps -aq --no-trunc | grep -q "$c" || fail "one of a stranger's containers is still there"; done
devcontainer exec --githost-git --workspace-folder "$w" $see | grep -qF "$sent" || fail "exec in the new one had none"

say "a command run there from a stranger's files takes it away again"
app() { docker ps -q --filter label=devcontainer.local_folder="$w" | head -1; }
for how in "exec --workspace-folder $w true" "set-up --container-id it" "--log-level info up --workspace-folder $w"; do
  kept true
  start
  devcontainer exec --githost-git --workspace-folder "$w" $see | grep -qF "$sent" || fail "none to take away, before: $how"
  kept false
  devcontainer $(printf %s "$how" | sed "s/--container-id .*/--container-id $(app)/") > /tmp/how.log 2>&1 || { cat /tmp/how.log; fail "$how"; }
  kept true
  [ -z "$(devcontainer exec --githost-git --workspace-folder "$w" $see 2> /dev/null || true)" ] || fail "exec had it after a stranger's: $how"
done

say "changed on a branch"
kept true
echo '# more' >> "$w/.devcontainer/Dockerfile"
start
[ ! -s "$w/seen.txt" ] || fail "a changed file had it"
say "all well"
