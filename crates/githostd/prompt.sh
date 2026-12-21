
# githost: in a codespace of their own, a person's prompt as Codespaces has it: their login, the folder and
# the branch. The devcontainers bases' own prompt reads GITHUB_USER the same way.
if [ -n "${GITHUB_USER-}" ] && [ -n "${PS1-}" ]; then
  __githost_branch() {
    local b
    b=$(git --no-optional-locks symbolic-ref --short HEAD 2>/dev/null ||
      git --no-optional-locks rev-parse --short HEAD 2>/dev/null) && printf '(%s) ' "$b"
  }
  PS1='\[\033[0;32m\]@${GITHUB_USER} \[\033[0m\]➜ \[\033[1;34m\]\w \[\033[0;36m\]$(__githost_branch)\[\033[0m\]\$ '
fi

# One opened before its repository was cloned (githostd's first_shell.rs) goes there at the first prompt after,
# unless they've moved.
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
