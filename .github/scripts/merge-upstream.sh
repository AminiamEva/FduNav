#!/usr/bin/env bash
set -euo pipefail

upstream="$(git rev-parse --verify "$1^{commit}")"
if git merge-base --is-ancestor "$upstream" HEAD; then
    echo "Fork already contains upstream commit $upstream."
    exit 0
fi

# Keep the fork's Actions configuration even when upstream modifies its own.
bot_git=(git -c user.name='github-actions[bot]'
    -c user.email='41898282+github-actions[bot]@users.noreply.github.com')
if ! "${bot_git[@]}" merge --no-ff --no-commit "$upstream"; then
    git rev-parse --quiet --verify MERGE_HEAD >/dev/null || exit 1
fi
git restore --source=HEAD --staged --worktree -- .github
conflicts="$(git diff --name-only --diff-filter=U)"
if [[ -n "$conflicts" ]]; then
    printf 'Upstream sync needs manual conflict resolution:\n%s\n' "$conflicts" >&2
    git merge --abort
    exit 1
fi
git diff --cached --quiet HEAD -- .github
"${bot_git[@]}" commit -m "Merge upstream $upstream"
