#!/usr/bin/env bash
# Build dist/relay-bundle.tar.gz for embedding in the Android app:
# src/, package.json, package-lock.json and a production-only, trimmed node_modules.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STAGE="$ROOT/dist/stage"
OUT="$ROOT/dist/relay-bundle.tar.gz"
rm -rf "$STAGE" "$OUT"; mkdir -p "$STAGE"
cp -r "$ROOT/src" "$ROOT/package.json" "$ROOT/package-lock.json" "$STAGE/"
cp "$ROOT/LICENSE" "$STAGE/" 2>/dev/null || true
(cd "$STAGE" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
NM="$STAGE/node_modules"
# sharp is an optional peer of Baileys with native prebuilds for the build host only; Baileys falls
# back to jimp (a direct dependency), so drop it.
rm -rf "$NM/sharp" "$NM/@img"
echo "node_modules before trim: $(du -sh "$NM" | cut -f1)"
find "$NM" \( -type d \( -name test -o -name tests -o -name __tests__ -o -name docs -o -name doc -o -name example -o -name examples -o -name .github -o -name benchmark -o -name benchmarks \) -prune -exec rm -rf {} + \)
find "$NM" -type f \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.map' -o -name '*.md' -o -name '*.markdown' -o -name '*.ts.map' -o -name '.npmignore' -o -name '.eslintrc*' -o -name '.prettierrc*' -o -name 'tsconfig*.json' -o -name '*.tsbuildinfo' \) -delete
echo "node_modules after trim:  $(du -sh "$NM" | cut -f1)"
NATIVE="$(find "$NM" -name '*.node' -type f || true)"
if [ -n "$NATIVE" ]; then
  echo "ERROR: native .node binaries found (will not load on Android):"; echo "$NATIVE"; exit 1
fi
echo "native .node binaries: none"
tar -C "$STAGE" -czf "$OUT" src package.json package-lock.json node_modules $( [ -f "$STAGE/LICENSE" ] && echo LICENSE )
node -e '
const b = require(process.argv[1] + "/node_modules/@whiskeysockets/baileys/package.json");
const r = require(process.argv[1] + "/package.json");
console.log("baileys " + b.version + " engines: " + JSON.stringify(b.engines || {}));
console.log("relay " + r.version + " engines: " + JSON.stringify(r.engines || {}));
' "$STAGE"
rm -rf "$STAGE"
echo "bundle: $OUT ($(du -h "$OUT" | cut -f1), $(stat -c %s "$OUT") bytes)"
