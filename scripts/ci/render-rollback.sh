#!/usr/bin/env bash
# Usage: render-rollback.sh <failed-commit-sha>
# Rolls the Render service back to its newest previous deploy that is not the failed commit.
# Env: RENDER_API_KEY, RENDER_SERVICE_ID. Set DRY_RUN=1 to print the chosen deploy without rolling back.
# The list/rollback calls follow Render's public API; confirm them against the current API docs during
# the staging rollback rehearsal that is part of the P0 exit criteria.
set -euo pipefail

failed_sha="${1:?failed commit sha required}"
: "${RENDER_API_KEY:?}" "${RENDER_SERVICE_ID:?}"
api="https://api.render.com/v1/services/${RENDER_SERVICE_ID}"

deploys=$(curl -fsS -H "Authorization: Bearer ${RENDER_API_KEY}" "${api}/deploys?limit=10")
target=$(echo "$deploys" | jq -r --arg sha "$failed_sha" '
  map(.deploy // .)
  | map(select((.status == "live" or .status == "deactivated") and (.commit.id // "") != $sha))
  | .[0].id // empty')

if [ -z "$target" ]; then
  echo "No previous healthy deploy found; manual intervention required." >&2
  exit 1
fi

echo "Rolling back ${RENDER_SERVICE_ID} to deploy ${target}"
if [ "${DRY_RUN:-0}" = "1" ]; then
  echo "DRY_RUN=1: not calling the rollback endpoint"
  exit 0
fi
curl -fsS -X POST -H "Authorization: Bearer ${RENDER_API_KEY}" -H "Content-Type: application/json" \
  -d "{\"deployId\": \"${target}\"}" "${api}/rollback" >/dev/null
echo "Rollback requested. Previous schema changes stay in place (all migrations are N-1 compatible)."
