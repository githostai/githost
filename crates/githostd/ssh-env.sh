# githost: the environment of a `gh codespace ssh` session (githostd's tunnel_sshd.rs).
[ -n "${GITHOST_SSH_ENV-}" ] && [ -r "$GITHOST_SSH_ENV" ] && . "$GITHOST_SSH_ENV"
# The person's own shell, once: not a command's, an editor's, or one opened inside it. Agents their Stop holds go
# on only when they say so, and somebody who works only here never sees the page that says it (standing_by.rs).
case "$0" in
-*)
  if [ -n "${GITHOST_SSH_ENV-}" ] && [ -z "${GITHOST_ARRIVED-}" ] && [ -t 1 ]; then
    export GITHOST_ARRIVED=1
    githost-runner held 2>/dev/null
  fi
  ;;
esac
