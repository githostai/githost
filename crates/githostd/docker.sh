#!/bin/sh
# docker, there when it's first used. The image puts this ahead of Docker's own on PATH.
#
# Docker isn't in the image: every machine would wait for it to be pulled at each cold start, and few use it.
# So the first `docker` on a machine installs it (about 40 s on standard-1), and starts it through
# `githost-runner docker`, which is how a workflow's job has it too (the runner crate's dockerd.rs): Docker
# Hub's mirror is asked first, and a container may be given a limit on memory. After that this only becomes
# Docker's own command. `devcontainer up` finds Docker by this name, so it needs nothing more.
real=/usr/bin/docker
socket=/var/run/docker.sock
log=/var/log/githost-docker.log
runner=/usr/local/bin/githost-runner

# As root, one at a time.
if [ "${1:-}" = --githost-make-ready ]; then
  if [ ! -x "$real" ] || [ ! -x /usr/sbin/dockerd ]; then
    echo "githost: installing Docker, which this machine doesn't have yet. It takes about a minute." >&2
    # Installing it mustn't start it, which some machines would do without what's above.
    policy=/usr/sbin/policy-rc.d
    [ -e "$policy" ] && policy= || { printf '#!/bin/sh\nexit 101\n' > "$policy" && chmod 755 "$policy"; }
    # The client is a package of its own from Debian 13 on.
    { apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        docker.io $(apt-cache show docker-cli > /dev/null 2>&1 && echo docker-cli) docker-buildx docker-compose; } \
      > "$log" 2>&1
    failed=$?
    [ -z "$policy" ] || rm -f "$policy"
    if [ "$failed" != 0 ]; then
      tail -n 5 "$log" >&2
      echo "githost: Docker couldn't be installed. All of what apt-get said is in $log." >&2
      exit 1
    fi
  fi
  [ ! -S "$socket" ] || exit 0
  setsid "$runner" docker < /dev/null >> "$log" 2>&1 &
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    [ ! -S "$socket" ] || exit 0
    sleep 0.25
  done
  echo "githost: Docker didn't start. Why is in $log." >&2
  exit 1
fi

if [ ! -x "$real" ] || [ ! -S "$socket" ]; then
  if [ "$(id -u)" = 0 ]; then as=; else as="sudo -n"; fi
  # -o: what's started there would otherwise keep the lock for as long as it runs.
  $as flock -o /run/githost-docker.lock /bin/sh "$0" --githost-make-ready || exit 1
fi
exec "$real" "$@"
