#!/usr/bin/env bash
# =============================================================================
# controlplane-to-spinoff.sh
#
# Migrate src/controlplane/** history from distributed-core into the
# dcore-control-plane spin-off repo.
#
# What this does:
#   1. Creates a fresh temporary clone of distributed-core.
#   2. Runs git filter-repo to extract only the src/controlplane/ subtree
#      (preserving full commit history for those files).
#   3. Initialises ~/Projects/dcore-control-plane (if it does not exist).
#   4. Pushes the filtered history into it.
#   5. Cleans up the temporary clone.
#
# Prerequisites:
#   - git filter-repo installed: pip install git-filter-repo  OR  brew install git-filter-repo
#   - SSH access to git@github.com:connorhoehn/distributed-core.git
#
# Run from any directory. All paths are absolute.
#
# After running this script, the only remaining manual steps are:
#   a. cd ~/Projects/dcore-control-plane && update README.md (see bottom of script)
#   b. Create a GitHub remote (optional): gh repo create connorhoehn/dcore-control-plane --private
#   c. Push to GitHub: git push -u origin main
#
# Hub task chain: hub#1672 (this migration) → hub#1673 (delete src/controlplane/ from distributed-core)
# =============================================================================

set -euo pipefail

SPINOFF_DIR="$HOME/Projects/dcore-control-plane"
TEMP_CLONE_DIR="/tmp/dc-filter-tmp-$$"
DC_REMOTE="git@github.com:connorhoehn/distributed-core.git"
FILTER_PATH="src/controlplane"

echo "==> Step 1: Cloning distributed-core into temp dir (read-only source)"
git clone "$DC_REMOTE" "$TEMP_CLONE_DIR"
cd "$TEMP_CLONE_DIR"

echo "==> Step 2: Running git filter-repo to extract $FILTER_PATH history"
# Rewrites the temp clone so only commits touching src/controlplane/ are kept.
# The temp clone is disposable — this does NOT touch the real distributed-core repo.
git filter-repo --path "$FILTER_PATH"

echo "==> Step 3: Initialising spin-off repo at $SPINOFF_DIR"
if [ -d "$SPINOFF_DIR/.git" ]; then
  echo "    (repo already exists, skipping git init)"
else
  mkdir -p "$SPINOFF_DIR"
  git -C "$SPINOFF_DIR" init --initial-branch=main
  git -C "$SPINOFF_DIR" commit --allow-empty -m "chore: initialise dcore-control-plane"
fi

echo "==> Step 4: Pushing filtered history into spin-off repo"
git remote add spinoff "$SPINOFF_DIR"
git push spinoff main --force
# --force is safe here: spinoff only has the empty-init commit if newly created.

echo "==> Step 5: Cleaning up temp clone"
cd /tmp
rm -rf "$TEMP_CLONE_DIR"

echo ""
echo "==> Done. Files now in $SPINOFF_DIR/src/controlplane/"
echo ""
echo "Next manual steps:"
echo "  1. cd $SPINOFF_DIR"
echo "  2. Update README.md (see template below)"
echo "  3. (Optional) Create GitHub remote:"
echo "       gh repo create connorhoehn/dcore-control-plane --private --source=. --remote=origin"
echo "       git push -u origin main"
echo ""
echo "==> README.md template for dcore-control-plane:"
cat <<'README_TEMPLATE'

# dcore-control-plane

Kubernetes operator, reconcilers, alerting, and intelligence layer for
distributed-core clusters. Extracted from `distributed-core` at v0.14.x.

## Runtime dependency

```json
{
  "dependencies": {
    "distributed-core": "github:connorhoehn/distributed-core#v0.14.2"
  }
}
```

## Contents (from distributed-core/src/controlplane)

- `alerting/` — AlertPipeline, WebhookSender
- `intelligence/` — AnomalyDetector, AutoScaler, PolicyEngine
- `metrics/` — AlertHistory
- `operator/` — operator entrypoint, leader election, reconcilers (RunbookExecutionController, ScaleWorkloadStep)
- `ui/static/` — pre-built dashboard assets

## History

Git history preserved from distributed-core via `git filter-repo --path src/controlplane/`.
README_TEMPLATE

echo ""
echo "==> Hub task chain:"
echo "    After README is updated and GitHub push done:"
echo "    - Mark hub#1672 (this migration) as done"
echo "    - Claim hub#1673 (delete src/controlplane/ from distributed-core)"
