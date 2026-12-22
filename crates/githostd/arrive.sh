
# githost: a shell opened before its repository was cloned (githostd's first_shell.rs) goes there at the first
# prompt after, unless its person has moved.
if [ -n "${GITHOST_COMING-}" ] && [ -n "${PS1-}" ]; then
  __githost_coming=$GITHOST_COMING
  unset GITHOST_COMING
  __githost_arrive() {
    [ -n "$__githost_coming" ] || return 0
    [ "$PWD" = "$HOME" ] || { __githost_coming= && return 0; }
    [ ! -d "$__githost_coming" ] || { cd "$__githost_coming" && __githost_coming=; }
  }
  PROMPT_COMMAND="__githost_arrive${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
fi
