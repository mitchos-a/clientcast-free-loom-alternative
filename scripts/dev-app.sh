#!/usr/bin/env bash
# Run the Swift shell from source against the repo's service (no bundle, system node).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export CLIENTCAST_SERVICE_DIR="$ROOT/service"
cd "$ROOT/mac" && swift run ClientCast
