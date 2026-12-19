set -e
# Comments stored by an older commit, then read by this one on the same data.
OLD_NAME=fda2bceae0
C=fda2bceae040738bf13f834b9b6f9cb4712fa7a0
got=
for i in 1 2 3 4; do timeout 60 git fetch -q --depth 1 origin $C && got=1 && break; sleep 5; done
[ -n "$got" ]
OLD=$(cd .. && pwd)/old
git worktree add -q --detach "$OLD" FETCH_HEAD
(cd "$OLD" && pnpm install --frozen-lockfile >/dev/null && pnpm build)
git config --global user.name walk && git config --global user.email walk@example.com
OLD="$OLD" OLD_NAME=$OLD_NAME node walk-tmp/walk.ts
