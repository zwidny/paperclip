#!/bin/bash
# Sync the remote stage checkout from the local repository without going through
# GitHub. The 207 host's HTTPS path to GitHub times out regularly; a git bundle
# over scp is deterministic and takes seconds.
#
# Usage: scripts/sync-stage-bundle.sh [host] [branch] [stage-dir]
set -euo pipefail

HOST=${1:-t207}
BRANCH=${2:-feat/openai-compatible-on-master}
STAGE=${3:-/tmp/paperclip-deploy-feat-openai-compatible-on-master}
BUNDLE=/tmp/paperclip-stage-$(date +%s).bundle

BASE=$(ssh -o BatchMode=yes "$HOST" "cd '$STAGE' && git rev-parse HEAD" 2>/dev/null || true)
if [ -n "$BASE" ] && git cat-file -e "$BASE" 2>/dev/null; then
  git bundle create "$BUNDLE" "$BASE..$BRANCH" >/dev/null
else
  # The remote revision is unknown locally: send the whole branch.
  git bundle create "$BUNDLE" "$BRANCH" >/dev/null
fi

scp -q "$BUNDLE" "$HOST:/tmp/"
ssh -o BatchMode=yes "$HOST" "cd '$STAGE' \
  && git fetch -q /tmp/$(basename "$BUNDLE") '$BRANCH' \
  && git reset -q --hard FETCH_HEAD \
  && echo stage=\$(git rev-parse --short HEAD)"
rm -f "$BUNDLE"
