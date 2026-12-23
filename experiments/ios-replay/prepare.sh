#!/bin/bash
# Experiment for neat#2338. Builds the replayer and four copies of NetNewsWire, each cold (its own source
# copy, package checkout and derived data), one after another. Usage: prepare.sh <work dir>
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); W=$1; JOBS=${JOBS:-8}
SHA=75b70b7
mkdir -p "$W"; cd "$W"
xcrun simctl list devices | grep -q ' neat-2338 (' || xcrun simctl create neat-2338 "iPhone 17" >/dev/null
[ -d nnw ] || { git clone -q --filter=blob:none https://github.com/Ranchero-Software/NetNewsWire nnw; git -C nnw checkout -q "$SHA"; }
DEST="generic/platform=iOS Simulator"
timed() { local name=$1; shift; local s=$(date +%s); "$@" > "$name.log" 2>&1 || { echo "$name FAILED"; tail -5 "$name.log"; exit 1; }; echo "$name $(( $(date +%s) - s ))" | tee -a build-seconds.txt; }
rm -f build-seconds.txt
timed replayer xcodebuild build-for-testing -project "$HERE/replayer/Replayer.xcodeproj" -scheme Replayer -destination "$DEST" -derivedDataPath dd-replayer
for c in base unchanged regression renamed; do
  rm -rf "src-$c" "dd-$c"; cp -R nnw "src-$c"
  case $c in
    regression) git -C "src-$c" apply "$HERE/patches/seeded-regression.patch";;
    renamed) git -C "src-$c" apply "$HERE/patches/renamed-button.patch";;
  esac
  # Their CI's own step: writes the API-key file with empty values.
  PROJECT_DIR="$W/src-$c" "src-$c/buildscripts/updateSecrets.sh" >/dev/null
  timed "$c" xcodebuild build -project "src-$c/NetNewsWire.xcodeproj" -scheme NetNewsWire-iOS -configuration Debug \
    -destination "$DEST" -derivedDataPath "dd-$c" -jobs "$JOBS" ONLY_ACTIVE_ARCH=YES ARCHS=arm64 \
    CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= COMPILER_INDEX_STORE_ENABLE=NO
done
