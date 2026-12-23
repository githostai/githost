
# githost: in a codespace of their own, a person's prompt as Codespaces has it: their login, the folder and
# the branch. The devcontainers bases' own prompt reads GITHUB_USER the same way. In a shell that works as an agent, the
# agent's name, and the last part of the folder: a machine's own name is 64 letters, which take a phone's whole width twice.
if [ -n "${GITHUB_USER-}${GITHOST_AGENT-}" ] && [ -n "${PS1-}" ]; then
  __githost_branch() {
    local b
    b=$(git --no-optional-locks symbolic-ref --short HEAD 2>/dev/null ||
      git --no-optional-locks rev-parse --short HEAD 2>/dev/null) && printf '(%s) ' "$b"
  }
  __githost_who="@${GITHUB_USER-}"
  if [ -n "${GITHOST_AGENT-}" ]; then
    __githost_who=${GITHOST_AGENT##*/}
    PROMPT_DIRTRIM=1
  fi
  PS1='\[\033[0;32m\]${__githost_who} \[\033[0m\]➜ \[\033[1;34m\]\w \[\033[0;36m\]$(__githost_branch)\[\033[0m\]\$ '
fi
