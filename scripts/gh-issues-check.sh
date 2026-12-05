#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOC_PATH="$ROOT_DIR/docs/github-issues-mirroring.md"
GH_TIMEOUT_SECONDS=8
GH_ISSUE_LIMIT="${GH_ISSUE_LIMIT:-300}"

printf '%s\n' "Checking GitHub issue visibility health..."
FAIL_COUNT=0

if [[ -f "$DOC_PATH" ]]; then
  echo "✓ docs/github-issues-mirroring.md exists"
else
  echo "✗ docs/github-issues-mirroring.md missing"
  FAIL_COUNT=$((FAIL_COUNT + 1))
fi

for template in bug.md decision.md feature.md investigation.md research.md spike.md task.md; do
  if [[ -f "$ROOT_DIR/.github/ISSUE_TEMPLATE/$template" ]]; then
    echo "✓ issue template: $template"
  else
    echo "✗ issue template missing: $template"
    FAIL_COUNT=$((FAIL_COUNT + 1))
  fi
done

if [[ -f "$ROOT_DIR/.github/PULL_REQUEST_TEMPLATE.md" ]]; then
  echo "✓ pull request template exists"
else
  echo "✗ pull request template missing"
  FAIL_COUNT=$((FAIL_COUNT + 1))
fi

if ! command -v rg >/dev/null 2>&1; then
  echo "rg missing: this check still works, but local token checks are reduced."
else
  if rg -q "issue-dag/2" "$DOC_PATH"; then
    echo "✓ docs require issue-dag/2 frontmatter"
  else
    echo "✗ docs missing issue-dag/2 frontmatter guidance"
    FAIL_COUNT=$((FAIL_COUNT + 1))
  fi
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "gh CLI not installed. Install and run with auth to perform remote Issue health checks."
  exit 0
fi
if ! command -v timeout >/dev/null 2>&1; then
  echo "timeout utility not available; cannot safely run remote checks."
  exit 0
fi

if ! timeout "$GH_TIMEOUT_SECONDS" gh auth status >/dev/null 2>&1; then
  echo "gh auth not configured. Remote health checks are unavailable."
  echo "When authenticated, run:"
  echo "  gh issue list --state open --json number,title,body --jq '.[] | select(.body == null or (.body | test(\"\\\\.dag: issue-dag/\") | not)) | \"#\" + (.number|tostring) + \" \" + .title + \" [missing issue-dag frontmatter]\"'"
  exit 0
fi

echo "Running remote health checks with gh auth..."
echo

missing_frontmatter=$(timeout "$GH_TIMEOUT_SECONDS" gh issue list --state open --limit "$GH_ISSUE_LIMIT" --json number,body --jq '.[] | select(.body == null or (.body | test("\\.dag: issue-dag/") | not)) | .number')
if [[ -n "$missing_frontmatter" ]]; then
  count=$(echo "$missing_frontmatter" | wc -l | tr -d ' ')
  echo "✗ open issues missing issue-dag frontmatter (run taskalisk doctor): $count"
  echo "$missing_frontmatter" | sed 's/^/#/' | head -n 5
  FAIL_COUNT=$((FAIL_COUNT + 1))
else
  echo "✓ open issue bodies carry issue-dag frontmatter"
fi

echo
echo "Tip: run taskalisk doctor for the full issue-dag report."

if [[ "$FAIL_COUNT" -gt 0 ]]; then
  echo
  echo "Health check failed with $FAIL_COUNT issue category(ies)."
  exit 1
fi
