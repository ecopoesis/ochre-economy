#!/usr/bin/env bash
#
# Promote staging to production: move the `production` branch up to `main`.
#
# The staging stack deploys `main`; the production stack (the one on the wall)
# deploys `production`. This is the only way production should change.
#
# Usage: deploy/promote.sh [--skip-ci]
#   --skip-ci   promote even if GitHub checks on main have not passed

set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# Job names in .github/workflows/dashboard.yml.
REQUIRED_CHECKS="check image"

skip_ci=0
case "${1:-}" in
  "") ;;
  --skip-ci) skip_ci=1 ;;
  *) echo "usage: deploy/promote.sh [--skip-ci]" >&2; exit 2 ;;
esac

git fetch --quiet origin
target=$(git rev-parse origin/main)

if current=$(git rev-parse --verify --quiet origin/production); then
  if [[ "$current" == "$target" ]]; then
    echo "production is already at main ($(git rev-parse --short "$target")). Nothing to promote."
    exit 0
  fi
  if ! git merge-base --is-ancestor "$current" "$target"; then
    echo "production has commits that are not on main; refusing to overwrite them:" >&2
    git log --oneline "$target..$current" >&2
    exit 1
  fi
  echo "Promoting to production:"
  git log --oneline "$current..$target"
else
  echo "Creating production at main ($(git rev-parse --short "$target"))."
fi

if [[ "$skip_ci" -eq 0 ]]; then
  command -v gh > /dev/null || { echo "gh is needed to check CI (or pass --skip-ci)" >&2; exit 1; }
  # One line per check run on the commit: "<name> <status> <conclusion>".
  checks=$(gh api "repos/{owner}/{repo}/commits/$target/check-runs" --paginate \
    --jq '.check_runs[] | "\(.name) \(.status) \(.conclusion // "-")"')
  # The dashboard workflow's jobs must each be present and green on this exact commit.
  # Absent counts as not passed; unrelated checks (the Pi image) do not matter here.
  for job in $REQUIRED_CHECKS; do
    result=$(grep -E "^$job " <<< "$checks" | head -n 1 || true)
    if [[ "$result" != "$job completed success" ]]; then
      echo "Check \"$job\" has not passed on main ($(git rev-parse --short "$target")): ${result:-not run yet}" >&2
      echo "Wait for it, fix main, or pass --skip-ci." >&2
      exit 1
    fi
  done
fi

# A plain push: git itself refuses anything that is not a fast-forward.
git push origin "$target:refs/heads/production"
echo "production is now at $(git rev-parse --short "$target"). Deploy the production stack to put it on the wall."
