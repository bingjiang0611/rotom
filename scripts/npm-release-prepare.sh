#!/usr/bin/env bash
# Only the unprivileged preparation job runs product/dependency code.
set -euo pipefail
: "${EXPECTED_SHA:?}" "${VERSION:?}" "${RELEASE_DIR:?}"
work=$(dirname "$RELEASE_DIR")
if [[ ${1:-} != isolated ]]; then
  mkdir -p "$work/bin" "$work/home" "$RELEASE_DIR"
  for tool in node npm npx python3 fd rg; do
    ln -s "$(command -v "$tool")" "$work/bin/$tool"
  done
  exec env -i HOME="$work/home" SHELL=/bin/bash LANG=en_US.UTF-8 \
    PATH="$work/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    NPM_CONFIG_CACHE="$work/cache" NPM_CONFIG_USERCONFIG="$work/user.npmrc" \
    NPM_CONFIG_GLOBALCONFIG="$work/global.npmrc" NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_REGISTRY=https://registry.npmjs.org \
    MODE="$MODE" EXPECTED_SHA="$EXPECTED_SHA" VERSION="$VERSION" RELEASE_DIR="$RELEASE_DIR" bash "$0" isolated
fi
if command -v pi; then echo "Global Pi found" >&2; exit 1; fi
test "$(git rev-parse HEAD)" = "$EXPECTED_SHA"
test -z "$(git status --porcelain)"
test "$(npm --version)" = 12.2.0
python3 -B scripts/npm-release-history.py
node --test scripts/npm-release-*.test.mjs
npm --prefix rotom run check:pi
npm --prefix rotom run pack:release -- "$RELEASE_DIR"
file="$RELEASE_DIR/rotom.tgz"
mv "$RELEASE_DIR/bingjiang0611-rotom-$VERSION.tgz" "$file"

# Use the exact registry tarball and independently verify its bytes before upgrading.
if [[ $MODE == rehearse ]]; then
  # The official latest and the disposable CI build have distinct commit stamps.
  old=$VERSION
else
  old=$(node --input-type=module -e '
  import {preflightRelease} from "./scripts/npm-release-handoff.mjs";
  import {checkAdvance} from "./scripts/npm-release-ci.mjs";
  const {currentTag} = await preflightRelease(process.argv[1],"latest");
  checkAdvance(process.env.VERSION,currentTag);
  console.log(currentTag)' "$file")
fi
curl -fsS --max-time 180 "https://registry.npmjs.org/@bingjiang0611/rotom/-/rotom-$old.tgz" -o "$work/old.tgz"
node scripts/npm-release-handoff.mjs verify "$work/old.tgz" latest
flags=(--ignore-scripts --no-audit --no-fund --replace-registry-host=never)
pi_version=$(node -p 'require("./rotom/runtime/pi/fork-build.json").version')
for mode in fresh upgrade; do
  prefix="$work/$mode"
  mkdir "$prefix"
  installed="$prefix/node_modules/@bingjiang0611/rotom"
  cli="$prefix/node_modules/.bin/rotom"
  if [[ $mode == upgrade ]]; then
    npm install --offline --prefix "$prefix" "$work/old.tgz" "${flags[@]}"
    test "$("$cli" --version)" = "$old"
  fi
  npm install --offline --prefix "$prefix" "$file" "${flags[@]}"
  "$cli" --version --verbose | tee "$work/$mode.version"
  grep -Fx "rotom $VERSION" "$work/$mode.version"
  grep -Fx "Pi fork $pi_version" "$work/$mode.version"
  python3 -I scripts/npm-release-files.py "$file" "$installed" | tee "$work/$mode.json"
  if [[ $mode == upgrade ]]; then
    cmp "$work/fresh.json" "$work/upgrade.json"
    npm uninstall --offline --prefix "$prefix" @bingjiang0611/rotom "${flags[@]}"
    test ! -e "$installed" && test ! -e "$cli" && test ! -L "$cli" || exit 1
  fi
done

# Keep installed bytes. Restore only absent maintenance files from the same commit.
installed="$work/fresh/node_modules/@bingjiang0611/rotom"
git clone -q --no-checkout --local . "$work/maintenance"
cd "$work/maintenance"
cp -R "$installed" rotom
git read-tree HEAD
git ls-files -z --deleted | git checkout-index -z --stdin
git diff --exit-code --stat
for component in rotom-pi rotom-subagents; do
  npm --prefix "packages/$component" ci "${flags[@]}"
done
npm --prefix rotom run test:distribution
pi=$(node "$installed/runtime/resolve-installed-pi.mjs" "$installed")
for enabled in 1 0; do
  ROTOM_DEFERRED_TOOLS="$enabled" PI_OFFLINE=1 node rotom/runtime/smoke-runtime.mjs "$pi" "$installed" > "$work/smoke.json"
  node --input-type=module - "$work/smoke.json" "$enabled" <<'JS'
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {buildContextFootprintReport} from "./rotom/runtime/report-context-footprint.mjs";
const runtime = JSON.parse(readFileSync(process.argv[2]));
assert.equal(runtime.deferredToolsEnabled, process.argv[3] === "1");
assert.equal(runtime.lifecycleErrors, 0);
assert.equal(buildContextFootprintReport({runtime, identity:{}, elapsedMs:0}).runtimeContractGate, "PASS");
JS
done
bash rotom/bin/check-personal > "$work/personal.log" 2>&1 || {
  grep -E '^(✖|ℹ fail|  "status"|  "reason")' "$work/personal.log" | head -20 || true
  exit 1
}
grep -E '^(ℹ (pass|fail|skipped)|  "runtimeContractGate"|  "status")' "$work/personal.log"
python3 -I scripts/npm-release-files.py "$file" "$PWD/rotom" maintenance > "$work/installed.json"
cmp "$work/fresh.json" "$work/installed.json"
