#!/usr/bin/env bash
# The MCP *client* conformance gate.
#
# The agent is a client, so this grades its wire behaviour with the official harness rather
# than our own fixtures: every scenario the harness ships for clients, run against
# `scripts/conformance-client.mjs`. Blocking — a failure is a client regression, not a
# flake (docs/conformance-client.md explains the two we found and fixed).
#
#   bash scripts/conformance-client.sh              # everything
#   bash scripts/conformance-client.sh tools_call   # one scenario
#
# Results land in `conformance-results/<scenario>/` (`checks.json`, `stdout.txt`,
# `stderr.txt`). No network credentials and no model inference are involved: the adapter's
# flags select the handshake shape a scenario grades.
set -euo pipefail
cd "$(dirname "$0")/.."

HARNESS="@modelcontextprotocol/conformance@0.1.16"
OUT="conformance-results"
ADAPTER="node scripts/conformance-client.mjs"

run() {
  local scenario="$1"
  shift
  echo "→ ${scenario}"
  npx -y "${HARNESS}" client \
    --command "${ADAPTER} $*" \
    --scenario "${scenario}" \
    --timeout 60000 \
    --output-dir "${OUT}/${scenario//\//-}"
}

if [[ $# -gt 0 ]]; then
  run "$@"
  exit 0
fi

# Handshake and a tool call: the two graded core scenarios.
run initialize
run tools_call --call

# OAuth discovery, in the four metadata shapes the spec allows.
run auth/metadata-default --auth
run auth/metadata-var1 --auth
run auth/metadata-var2 --auth
run auth/metadata-var3 --auth

# The step-up only fires for an operation that needs more scope than the token has, so
# this scenario needs a tool call, not just a listing.
CONFORMANCE_TOOL=conformance_test-tool run auth/scope-step-up --auth --call

# Resource binding and the four token-endpoint authentication styles.
run auth/resource-mismatch --auth
run auth/token-endpoint-auth-basic --auth
run auth/token-endpoint-auth-post --auth
run auth/token-endpoint-auth-none --auth

# Scope selection and offline (refresh-token) access.
run auth/scope-from-www-authenticate --auth
run auth/scope-from-scopes-supported --auth
run auth/scope-omitted-when-undefined --auth
run auth/scope-retry-limit --auth
run auth/offline-access-scope --auth
run auth/offline-access-not-supported --auth

# 2025-03-26 deployments publish no PRM and may publish no metadata at all; no client
# identity is configured here, so dynamic registration is exercised.
run auth/2025-03-26-oauth-metadata-backcompat --auth
run auth/2025-03-26-oauth-endpoint-fallback --auth

# The client's identity is configuration: CIMD uses a metadata-document URL,
# pre-registration uses an operator-supplied id and secret.
CONFORMANCE_CLIENT_METADATA_URL=https://conformance-test.local/client-metadata.json \
  run auth/basic-cimd --auth
CONFORMANCE_CLIENT_ID=pre-registered-client CONFORMANCE_CLIENT_SECRET=pre-registered-secret \
  run auth/pre-registration --auth

# Machine-to-machine: the harness hands the client its identity through
# MCP_CONFORMANCE_CONTEXT, which the adapter reads — no credentials in argv.
run auth/client-credentials-basic --auth --client-credentials
run auth/client-credentials-jwt --auth --client-credentials

# Enterprise managed OAuth (SEP-990): IdP ID token → ID-JAG → jwt-bearer assertion.
run auth/cross-app-access-complete-flow --auth --cross-app

# Both of these need a tool call: elicitation is requested during one, and the SSE
# scenario closes the tool stream mid-response.
CONFORMANCE_TOOL=conformance_test_client_elicitation_defaults \
  run elicitation-sep1034-client-defaults --call --elicitation
CONFORMANCE_TOOL=conformance_test_reconnection run sse-retry --call
