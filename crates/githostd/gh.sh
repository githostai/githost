#!/bin/sh
# gh, signed in to githost as the session's agent, the way git already is. The image puts this ahead of
# GitHub's own gh on PATH.
#
# gh takes a host other than github.com as GitHub Enterprise: its token from GH_ENTERPRISE_TOKEN, its
# API at <host>/api/v3 and <host>/api/graphql, which githost serves. The token is the one git's
# credential helper hands out for githost (githostd's: per session, or in a person's own terminal in their
# codespace, their own for its repository), asked again at every call, so a
# renewed credential is never stale here and nothing is written to disk. GH_HOST makes githost the
# host gh means outside a clone that names another, unless a GitHub token is saved as a key; a clone of
# github.com still goes to GitHub. Whatever the session set itself is left as it is. The token is in
# gh's own environment only: this script's shell is replaced by gh, and the session's is untouched.
#
# A saved sign-in is never used, and gh refuses to sign in to githost, as it does wherever it's given a
# token: what a person saves on a machine where agents work is where the agents read. That holds in a
# person's own terminal in their codespace too, while agents there run outside Claude Code's sandbox as
# the same user (githost/program#474, 1282). Once a walls test shows agents there can't read it, a
# person's own terminal can sign in to gh as on their laptop, and this refusal goes. Until then it's
# refused for any host, since a GitHub sign-in saved there is as readable as githost's. Nobody but those
# trying codespaces meets it, as none opens to people before the walls, so it says no more than that.
if [ "${GITHOST_OWN_TERMINAL:-}" = 1 ]; then
  case "${1:-} ${2:-}" in
    "auth login" | "auth refresh")
      echo "Signing in to gh isn't available in this terminal." >&2
      exit 1
      ;;
  esac
fi
if [ -n "${GITHOST_URL:-}" ] && [ -z "${GH_ENTERPRISE_TOKEN:-}" ]; then
  scheme=${GITHOST_URL%%://*}
  host=${GITHOST_URL#*://}
  host=${host%%/*}
  said=$(printf 'protocol=%s\nhost=%s\n\n' "$scheme" "$host" |
    GIT_TERMINAL_PROMPT=0 git credential fill 2>&1)
  token=$(printf '%s\n' "$said" | sed -n 's/^password=//p')
  if [ -n "$token" ]; then
    GH_ENTERPRISE_TOKEN=$token
    export GH_ENTERPRISE_TOKEN
    # A GitHub token saved as a key (GH_TOKEN) says the session means GitHub: its default stays.
    if [ -z "${GH_HOST:-}" ] && [ -z "${GH_TOKEN:-}" ] && [ -z "${GITHUB_TOKEN:-}" ]; then
      GH_HOST=$host
      export GH_HOST
    fi
  else
    # A person's own terminal hears why githost-runner gave none, as git push does.
    if [ "${GITHOST_OWN_TERMINAL:-}" = 1 ]; then
      printf '%s\n' "$said" | sed -n 's/^githost-runner credential: /githost: /p' >&2
    fi
    # Given nothing, gh would use a saved sign-in, or save one. This opens nothing, and is only for hosts
    # other than github.com.
    GH_ENTERPRISE_TOKEN=no-credential-from-githost
    export GH_ENTERPRISE_TOKEN
  fi
  if [ "${1:-} ${2:-}" = "auth login" ]; then
    case "$*" in
      *"$host"*) ;; # gh refuses it.
      *) echo "This is saved where the agent reads it, so the agent can use it too." >&2 ;;
    esac
  fi
fi
exec /usr/bin/gh "$@"
