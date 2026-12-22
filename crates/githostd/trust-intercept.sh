#!/bin/sh
# Makes the programs in a container trust the certificate Cloudflare makes for the HTTPS calls that githost
# answers (apps/engine/src/key-egress.ts), so that they use a key with nothing of their own changed. The
# certificate is made when the container starts, so this runs at each start, before anything else, as root
# or as someone who may become root. Then it runs the rest of its line as whoever started it.
#
# The other half is the variables by which programs with a list of their own are told to use the system's,
# which the engine sets with GITHOST_INTERCEPT (apps/engine/src/agent-keys.ts TRUST_ENV) and githostd passes
# on to its sessions. Without GITHOST_INTERCEPT (no saved key, or Docker on someone's machine) it does nothing.
#
# The certificate goes on the end of the system's list, which those variables name, and the program starts.
# update-ca-certificates, which makes the list again and the folder of links some programs look in, takes a second
# or more on a small machine, so it runs behind the start. It puts its list in place whole, ours in it.
# It clears the folder's links before it makes them again, so for the first seconds a program that reads the folder and
# not the list may trust nothing.
ca=/etc/cloudflare/certs/cloudflare-containers-ca.crt
list=/etc/ssl/certs/ca-certificates.crt
if [ "${GITHOST_INTERCEPT:-}" = 1 ]; then
  sudo=
  [ "$(id -u)" = 0 ] || sudo='sudo -n'
  n=0
  while [ ! -s "$ca" ] && [ "$n" -lt 50 ]; do sleep 0.1; n=$((n + 1)); done
  if [ -s "$ca" ] && [ -s "$list" ] && { echo && cat "$ca"; } | $sudo tee -a "$list" >/dev/null; then
    # Twice in the background, so it's init's child and never the program's.
    ( (
      $sudo cp "$ca" /usr/local/share/ca-certificates/githost-intercept.crt &&
        $sudo nice -n 19 update-ca-certificates 2>/dev/null ||
        echo "githost: couldn't make the system's folder of certificates again, so a program that reads it may fail to use a key" >&2
    ) </dev/null >/dev/null & )
  elif ! { $sudo cp "$ca" /usr/local/share/ca-certificates/githost-intercept.crt &&
    $sudo update-ca-certificates >/dev/null 2>&1; }; then
    echo "githost: couldn't add the intercept's certificate, so calls that use a key will fail" >&2
  fi
fi
exec "$@"
