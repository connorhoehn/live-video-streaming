#!/usr/bin/env bash
# Pre-push hook: run TypeScript type checking before pushing.
# Install: ln -sf ../../scripts/pre-push-hook.sh .git/hooks/pre-push
#
# This catches type errors that were removed from the Docker build (hub#1123)
# but should still be validated before pushing code.

set -e

echo "Running TypeScript type check..."

# Check if ui directory exists (monorepo structure)
if [ -d "ui" ]; then
  cd ui
  if [ -f "package.json" ] && grep -q "typecheck" package.json; then
    npm run typecheck
    echo "✅ TypeScript type check passed"
  else
    echo "⚠️  No typecheck script found in ui/package.json"
  fi
else
  echo "⚠️  No ui directory found, skipping typecheck"
fi

exit 0
