#!/bin/bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
out=$(mkdir -p "$1" && cd "$1" && pwd)
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cp -R src package.json RELEASE_NOTES.md tsconfig.json vite.config.js svelte.config.js "$tmp/"
ln -s "$root/node_modules" "$tmp/node_modules"
mkdir "$tmp/src-tauri"; ln -s "$root/src-tauri/icons" "$tmp/src-tauri/icons"
cp scripts/perf/native-scenario.ts "$tmp/src/lib/nativeScenario.ts"
sed -i '' 's/m.runScenario({/import("$lib\/nativeScenario").then(b => b.runScenario({/; /nativeScenario/s/}));/})));/' "$tmp/src/routes/center/+page.svelte"
sed -i '' '/const stop = initAppearance();/a\
    if (location.search.includes("noteId=")) void import("$lib/nativeScenario");
' "$tmp/src/routes/+layout.svelte"
(cd "$tmp" && "$root/node_modules/.bin/vite" build)
config=$(python3 -c 'import json,sys;print(json.dumps(dict(identifier="org.inkpin.nativeperf",productName="InkPinPerf",build=dict(frontendDist=sys.argv[1],beforeBuildCommand=""))))' "$tmp/build")
pnpm tauri build --debug --no-bundle --config "$config"
cp src-tauri/target/debug/pinnote "$out/InkPinPerf"
