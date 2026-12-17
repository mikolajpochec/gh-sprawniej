#!/bin/sh
# One file per system that runs without Bun, named as `gh extension install` looks for them in a release.
# It never reads bunfig.toml, .env, tsconfig.json or package.json from the folder it is started in.
set -e
cd "$(dirname "$0")"
# every release is made with this Bun, so a build can be made again and compared
BUN_VERSION=1.3.14
[ "$(bun --version)" = "$BUN_VERSION" ] || { echo "Build with Bun $BUN_VERSION (bun upgrade, or https://bun.sh)." >&2; exit 1; }
# gh's names (Go's) on the left, Bun's on the right (baseline: also for x64 processors without AVX2)
for pair in darwin-arm64:darwin-arm64 darwin-amd64:darwin-x64 linux-amd64:linux-x64-baseline linux-arm64:linux-arm64 windows-amd64:windows-x64-baseline; do
  name=${pair%%:*}
  target=${pair#*:}
  out=dist/gh-sprawniej-$name
  [ "$name" = windows-amd64 ] && out=$out.exe
  bun build --compile --target="bun-$target" --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    --no-compile-autoload-tsconfig --no-compile-autoload-package-json ./main.ts --outfile "$out"
done
