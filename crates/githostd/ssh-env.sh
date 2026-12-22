# githost: the environment of a `gh codespace ssh` session (githostd's tunnel_sshd.rs).
[ -n "${GITHOST_SSH_ENV-}" ] && [ -r "$GITHOST_SSH_ENV" ] && . "$GITHOST_SSH_ENV"
# The person's own shell, once: not a command's, an editor's, or one opened inside it.
case "$0" in
-*)
  if [ -n "${GITHOST_SSH_ENV-}" ] && [ -z "${GITHOST_ARRIVED-}" ] && [ -t 0 ] && [ -t 1 ] &&
    [ "$(tty)" = "${SSH_TTY-}" ]; then
    export GITHOST_ARRIVED=1
    # Agents their Stop holds go on only when they say so, and somebody who works only here never sees the page
    # that says it (standing_by.rs).
    githost-runner held 2>/dev/null
    # Their shell is the machine's, and this only shows it, so it outlives the connection (ssh_shell.rs). This one
    # goes on by itself only where that can't be: 75.
    githost-runner ssh-shell 2>/dev/null
    __githost_ended=$?
    [ "$__githost_ended" = 75 ] || exit "$__githost_ended"
    unset __githost_ended
  fi
  ;;
esac
# The session's PATH, in the shell shown: /etc/profile has just set its own.
if [ -n "${GITHOST_SSH_PATH-}" ]; then
  PATH=$GITHOST_SSH_PATH
  unset GITHOST_SSH_PATH
fi
