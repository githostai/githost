#!/bin/sh
# gh, signed in to githost as the session's agent, the way git already is. The image puts this ahead of
# GitHub's own gh on PATH.
#
# gh takes a host other than github.com as GitHub Enterprise: its token from GH_ENTERPRISE_TOKEN, its
# API at <host>/api/v3 and <host>/api/graphql, which githost serves. The token is the one git's
# credential helper hands out for githost (githostd's, per session), asked again at every call, so a
# renewed credential is never stale here and nothing is written to disk. GH_HOST makes githost the
# host gh means outside a clone that names another, unless a GitHub token is saved as a key; a clone of
# github.com still goes to GitHub. Whatever the session set itself is left as it is. The token is in
# gh's own environment only: this script's shell is replaced by gh, and the session's is untouched.
#
# In a person's own terminal in their own codespace, which githostd marks with GITHOST_OWN_TERMINAL,
# signing in is left to gh, and a sign-in they saved is used in place of git's. Anywhere else a saved
# one is never used, and gh refuses to sign in to githost, as it does wherever it's given a token: what
# a person saves in an agent's machine is where the agent reads. The mark only chooses which sign-in is
# used. It keeps nothing secret, since an agent can set it too. What protects a person is that none is
# saved in an agent's machine.
if [ -n "${GITHOST_URL:-}" ] && [ -z "${GH_ENTERPRISE_TOKEN:-}" ]; then
  scheme=${GITHOST_URL%%://*}
  host=${GITHOST_URL#*://}
  host=${host%%/*}
  if [ "${GITHOST_OWN_TERMINAL:-}" = 1 ]; then
    case "${1:-} ${2:-}" in
      "auth login" | "auth logout" | "auth refresh" | "auth switch" | "auth setup-git") exec /usr/bin/gh "$@" ;;
    esac
    if /usr/bin/gh auth token --hostname "$host" > /dev/null 2>&1; then
      if [ -z "${GH_HOST:-}" ] && [ -z "${GH_TOKEN:-}" ] && [ -z "${GITHUB_TOKEN:-}" ]; then
        GH_HOST=$host
        export GH_HOST
      fi
      exec /usr/bin/gh "$@"
    fi
  fi
  token=$(printf 'protocol=%s\nhost=%s\n\n' "$scheme" "$host" |
    GIT_TERMINAL_PROMPT=0 git credential fill 2>/dev/null | sed -n 's/^password=//p')
  if [ -n "$token" ]; then
    GH_ENTERPRISE_TOKEN=$token
    export GH_ENTERPRISE_TOKEN
    # A GitHub token saved as a key (GH_TOKEN) says the session means GitHub: its default stays.
    if [ -z "${GH_HOST:-}" ] && [ -z "${GH_TOKEN:-}" ] && [ -z "${GITHUB_TOKEN:-}" ]; then
      GH_HOST=$host
      export GH_HOST
    fi
  elif [ "${GITHOST_OWN_TERMINAL:-}" != 1 ]; then
    # Given nothing, gh would use a saved sign-in, or save one. This opens nothing, and is only for hosts
    # other than github.com.
    GH_ENTERPRISE_TOKEN=no-credential-from-githost
    export GH_ENTERPRISE_TOKEN
  fi
  if [ "${GITHOST_OWN_TERMINAL:-}" != 1 ] && [ "${1:-} ${2:-}" = "auth login" ]; then
    case "$*" in
      *"$host"*) ;; # gh refuses it.
      *) echo "This is saved where the agent reads it, so the agent can use it too." >&2 ;;
    esac
  fi
fi
exec /usr/bin/gh "$@"
