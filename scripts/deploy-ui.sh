#!/bin/bash
# Deploy only the browser bundle: build ui/dist locally, copy it into the running
# server container, done. No image rebuild, no container restart — Express serves
# the directory from disk, so a hard refresh picks it up.
#
# Usage: scripts/deploy-ui.sh [host] [container]
set -euo pipefail

HOST=${1:-t207}
CONTAINER=${2:-docker-server-1}
REPO_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

cd "$REPO_ROOT"
echo "==> building @paperclipai/ui"
timeout 900 pnpm --filter @paperclipai/ui build

echo "==> copying ui/dist to ${HOST}:${CONTAINER}"
DEST=/tmp/paperclip-ui-dist-$$
rsync -az --delete ui/dist/ "$HOST:$DEST/"
ssh -o BatchMode=yes "$HOST" "docker cp '$DEST/.' '$CONTAINER:/app/ui/dist/' && rm -rf '$DEST'"

echo "==> done (hard-refresh the page)"
