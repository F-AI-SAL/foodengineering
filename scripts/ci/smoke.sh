#!/usr/bin/env bash
# Usage: smoke.sh <api-base-url> <expected-commit-sha> [timeout-seconds]
# Waits until /health/ready reports the expected commit, then exercises liveness and a public read path.
set -euo pipefail

base="${1:?api base url required}"
expected="${2:?expected commit sha required}"
timeout="${3:-600}"
base="${base%/}"
deadline=$((SECONDS + timeout))

echo "Waiting for ${base}/health/ready to report ${expected} (timeout ${timeout}s)"
until curl -fsS --max-time 10 "${base}/health/ready" 2>/dev/null | jq -e --arg sha "$expected" '.status == "ok" and .version == $sha' >/dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "Timed out waiting for ${expected} to become ready" >&2
    exit 1
  fi
  sleep 10
done

echo "Deployed version is ready; running smoke checks"
curl -fsS --max-time 10 "${base}/health/live" >/dev/null
curl -fsS --max-time 10 "${base}/health" >/dev/null
curl -fsS --max-time 15 "${base}/menu?pageSize=1" >/dev/null
echo "Smoke checks passed for ${expected}"
