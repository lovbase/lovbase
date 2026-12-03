#!/usr/bin/env bash
# Confirm the thing that just deployed is actually serving.
#
# `wrangler deploy` returns once the upload is accepted, which is not the same as the site
# answering: a Worker can deploy cleanly and still throw on every request (a missing secret fails
# the config check at first use, a missing binding fails the first database call). This happened
# before, on the previous host — a green build, a SUCCESS deployment and a 502 for every request.
# A green pipeline has to mean the site answers, so this asks the site.
set -euo pipefail

: "${DEPLOY_URL:?}"

echo "→ waiting for $DEPLOY_URL"
for attempt in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$DEPLOY_URL/" 2>/dev/null) || true
  echo "   [$attempt] $code"
  if [ "$code" = "200" ]; then
    echo "✓ serving"
    exit 0
  fi
  sleep 10
done

echo "✗ $DEPLOY_URL never returned 200" >&2
exit 1
