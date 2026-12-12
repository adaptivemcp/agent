#!/usr/bin/env bash
# Local gates. GitHub Actions runs only `.github/workflows/release.yml` — a pushed `v*` tag
# publishes through npm trusted publishing, which is not a gate. The gates run on the machine
# that holds the checkout, so there is no hosted runner to configure or bill.
#
#   pnpm ci                      # verify: install, lint, typecheck, build, test, coverage
#   pnpm ci --conformance        # the official client harness, every scenario
#   pnpm ci --integration-qc     # real QueryCleaner/QC server over stdio (needs ../qc)
#   pnpm ci --all                # verify + conformance
#
# Cheap checks first, so a lint or type error fails in seconds rather than after a build.
set -euo pipefail
cd "$(dirname "$0")/.."

# The `@adaptivemcp/*` dependencies come from npm (they are published, not `link:`ed), so
# this installs from the registry and needs no sibling checkout.
run_verify() {
  pnpm install --frozen-lockfile
  pnpm lint
  # The tree is formatted, so the documented command is finally true and drift cannot come back.
  pnpm format:check
  pnpm typecheck
  pnpm build
  pnpm test
  # Ratcheted v8 thresholds (vitest.config.ts). Type-only modules and the CLI/REPL entry
  # points are excluded; what it measures is the library core and adapters, by import.
  pnpm test:coverage
}

run_conformance() {
  bash scripts/conformance-client.sh
}

run_integration_qc() {
  # `src/mcp/qc-mcp.integration.test.ts` looks for a sibling checkout three levels up
  # (`mcp/adaptivemcp/agent` → `mcp/qc`) and skips itself when it is absent. It is opt-in
  # here for the same reason it was opt-in when hosted: it needs QC's Python toolchain.
  if [[ ! -x ../../../qc/.venv/bin/qc ]]; then
    echo "[ci] no sibling QC checkout at ../../../qc (.venv/bin/qc); the test will skip" >&2
  fi
  pnpm test:integration
}

case "${1:-verify}" in
  verify) run_verify ;;
  --conformance | conformance) run_conformance ;;
  --integration-qc | integration-qc) run_integration_qc ;;
  --all | all) run_verify && run_conformance ;;
  *)
    echo "usage: scripts/ci.sh [verify|--conformance|--integration-qc|--all]" >&2
    exit 2
    ;;
esac

echo "[ci] passed: ${1:-verify}"
