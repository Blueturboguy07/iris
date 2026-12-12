#!/usr/bin/env bash
# Fails when the Iris build number about to be released is not higher than the
# build number of the latest public Iris release.
#
# Why: Mac Iris updates through Sparkle, and Sparkle offers an update only when
# the feed's sparkle:version (the build number, CFBundleVersion =
# CURRENT_PROJECT_VERSION) is higher than the installed app's. 0.9.17 and
# 0.9.18 both shipped build 33, so 0.9.17 users were never offered 0.9.18, and
# nothing anywhere said so. This check makes that mistake a red build instead.
#
# Windows has no such trap: it compares the release tag with package.json's
# version, and iris-release.yml already fails a tag that does not match it.
#
# Usage: check-build-number-rises.sh <new-build-number> [this-tag] [fail|warn]
#   this-tag  the tag this run builds (iris-vX.Y.Z), or empty for a branch.
#             A release with this tag is left out of "the latest public
#             release", so a re-run of an already-public tag compares with
#             the release before it.
#   fail|warn fail (default) exits 1 on a problem; warn prints the same message
#             as a GitHub warning and exits 0 (dry runs, which upload nothing).
# Needs: gh (GH_TOKEN, GH_REPO), and on macOS hdiutil + PlistBuddy for the
# fallback that reads an older release's dmg.
set -euo pipefail

NEW_BUILD="${1:?usage: check-build-number-rises.sh <new-build-number> [this-tag] [fail|warn]}"
THIS_TAG="${2:-}"
MODE="${3:-fail}"
REPO="${GH_REPO:?set GH_REPO, e.g. Blueturboguy07/iris}"
DMG_NAME="Iris-assistant.dmg"
WHERE="CURRENT_PROJECT_VERSION in iris-macos/leanring-buddy.xcodeproj/project.pbxproj (both lines of the Iris target, Debug and Release)"
BUILD_NUMBER_PATTERN='^[0-9]+(\.[0-9]+){0,3}$'

problem() {
  if [ "$MODE" = "warn" ]; then
    echo "::warning::$1 (dry run: nothing is uploaded, so this run goes on)"
    exit 0
  fi
  echo "::error::$1"
  exit 1
}

# "$1" is higher than "$2", comparing dot-separated numbers one by one; a
# missing part counts as 0. Works in the bash 3.2 that macOS ships.
is_higher() {
  local -a a b
  IFS=. read -r -a a <<< "$1"
  IFS=. read -r -a b <<< "$2"
  local n=${#a[@]}
  [ ${#b[@]} -gt "$n" ] && n=${#b[@]}
  local i x y
  for ((i = 0; i < n; i++)); do
    x=${a[i]:-0}
    y=${b[i]:-0}
    if ((10#$x > 10#$y)); then return 0; fi
    if ((10#$x < 10#$y)); then return 1; fi
  done
  return 1
}

echo "$NEW_BUILD" | grep -Eq "$BUILD_NUMBER_PATTERN" ||
  problem "Not a build number: '$NEW_BUILD'. Set $WHERE to a whole number."

PREVIOUS_TAG="$(THIS_TAG="$THIS_TAG" gh api "repos/$REPO/releases?per_page=100" --jq '
  [ .[]
    | select(.draft == false and .prerelease == false)
    | select(.tag_name | startswith("iris-v"))
    | select(.tag_name != env.THIS_TAG) ]
  | sort_by(.published_at) | last | .tag_name // ""')" ||
  problem "Could not read the list of Iris releases from GitHub, so the build number $NEW_BUILD was not checked."

if [ -z "$PREVIOUS_TAG" ]; then
  echo "No earlier public Iris release: build number $NEW_BUILD needs no check."
  exit 0
fi

WORK="$(mktemp -d)"
trap 'hdiutil detach -quiet "$WORK/mount" >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT

# 1. The build-number file the release workflow uploads since 0.9.19.
PREVIOUS_BUILD=""
SOURCE="$DMG_NAME.bundle-version"
if gh release download "$PREVIOUS_TAG" -R "$REPO" -p "$DMG_NAME.bundle-version" -D "$WORK" >/dev/null 2>&1; then
  PREVIOUS_BUILD="$(tr -d '[:space:]' < "$WORK/$DMG_NAME.bundle-version")"
fi

# 2. Releases before 0.9.19 have no such file: read the app inside their dmg.
if [ -z "$PREVIOUS_BUILD" ]; then
  SOURCE="$DMG_NAME (no $DMG_NAME.bundle-version on that release)"
  if gh release download "$PREVIOUS_TAG" -R "$REPO" -p "$DMG_NAME" -D "$WORK" >/dev/null 2>&1; then
    mkdir -p "$WORK/mount"
    if hdiutil attach -readonly -nobrowse -quiet -mountpoint "$WORK/mount" "$WORK/$DMG_NAME"; then
      PREVIOUS_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$WORK/mount/Iris.app/Contents/Info.plist" 2>/dev/null || true)"
      hdiutil detach -quiet "$WORK/mount" || true
    fi
  fi
fi

echo "$PREVIOUS_BUILD" | grep -Eq "$BUILD_NUMBER_PATTERN" ||
  problem "Could not read the build number of $PREVIOUS_TAG (neither $DMG_NAME.bundle-version nor its $DMG_NAME), so the build number $NEW_BUILD was not checked."

echo "Latest public release: $PREVIOUS_TAG, build $PREVIOUS_BUILD (from $SOURCE). This build: $NEW_BUILD."

if ! is_higher "$NEW_BUILD" "$PREVIOUS_BUILD"; then
  NEXT="higher than $PREVIOUS_BUILD"
  echo "$PREVIOUS_BUILD" | grep -Eq '^[0-9]+$' && NEXT="$((10#$PREVIOUS_BUILD + 1))"
  problem "Iris build number $NEW_BUILD is not higher than $PREVIOUS_BUILD, the build number of the latest public release $PREVIOUS_TAG. Mac Iris would offer no update, and nothing would say why. Raise $WHERE to $NEXT in the release commit, then tag that commit."
fi

echo "Build number $NEW_BUILD is higher than $PREVIOUS_BUILD: Mac Iris will offer this release as an update."
