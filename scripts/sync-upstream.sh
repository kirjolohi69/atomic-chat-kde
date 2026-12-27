#!/usr/bin/env bash
# Fetch and merge the latest upstream commits from atomicbot-ai/atomic-chat.
set -euo pipefail

UPSTREAM_URL="https://github.com/atomicbot-ai/atomic-chat.git"
UPSTREAM_BRANCH="${1:-main}"

if ! git remote get-url upstream >/dev/null 2>&1; then
  echo "==> Adding upstream remote: $UPSTREAM_URL"
  git remote add upstream "$UPSTREAM_URL"
fi

echo "==> Fetching upstream/$UPSTREAM_BRANCH..."
git fetch --no-tags upstream "$UPSTREAM_BRANCH"

echo "==> Merging upstream/$UPSTREAM_BRANCH into $(git branch --show-current)..."
git merge --no-edit "upstream/$UPSTREAM_BRANCH"

echo ""
echo "Upstream sync complete. Rebuild & upgrade your single-folder install in place with:"
echo "  ./scripts/install-kde-portable.sh /path/to/atomic-chat-kde"
