#!/bin/sh
# Lossless PNG optimizer for the checkout (same engine as Editor Studio's Map optimizer).
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
exec php "$ROOT/editor-studio/tools/optimize-png.php" "$@"
