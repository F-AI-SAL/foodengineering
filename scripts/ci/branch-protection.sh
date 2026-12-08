#!/usr/bin/env bash
# One-time setup (needs repo admin): require the "CI OK" check and pull requests on main.
# Usage: scripts/ci/branch-protection.sh <owner/repo> [required-approvals]   e.g. REVIEWS=0 for a solo maintainer
set -euo pipefail

repo="${1:?owner/repo required}"
reviews="${2:-1}"

gh api -X PUT "repos/${repo}/branches/main/protection" --input - <<JSON
{
  "required_status_checks": { "strict": true, "contexts": ["CI OK"] },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "required_approving_review_count": ${reviews},
    "dismiss_stale_reviews": true
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
