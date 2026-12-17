#!/usr/bin/env bash
# Publishes one workspace to npm with the run's dist-tag. Retries once, after a pause, only when npm answers 409
# "Failed to save packument": npm returns it for the first publish of a package name that was unpublished earlier.
# Any other failure stops at once. Usage: npmPublishWithRetry.sh packages/core
set -euo pipefail
workspace=$1
for attempt in 1 2; do
  if output=$(npm publish -w "$workspace" --tag "$DIST_TAG" --access public 2>&1); then
    printf '%s\n' "$output"
    exit 0
  fi
  printf '%s\n' "$output" >&2
  if [ "$attempt" = 1 ] && printf '%s' "$output" | grep -q 'E409'; then
    echo "npm answered 409 for $workspace; retrying once in 90 seconds" >&2
    sleep 90
    continue
  fi
  exit 1
done
