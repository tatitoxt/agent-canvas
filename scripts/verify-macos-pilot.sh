#!/usr/bin/env bash
set -euo pipefail

check_backup=false
if [[ "${1-}" == --check-backup ]]; then
  check_backup=true
  shift
fi
if [[ $# -ne 4 && $# -ne 5 ]]; then
  echo "Usage: $0 [--check-backup] <dmg> <bundle identifier> <version> <architecture> [Apple team ID]" >&2
  exit 2
fi

dmg=$1
team_id=${5-}
if [[ $# -eq 5 && ! "$team_id" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "Expected a ten-character Apple team ID." >&2
  exit 2
fi

hdiutil verify "$dmg"
if [[ -n "$team_id" ]]; then
  # Apple Developer ID intermediate and Developer ID Application leaf.
  requirement="=anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$team_id\""
  codesign --verify --strict -R "$requirement" "$dmg"
  xcrun stapler validate "$dmg"
fi

mount_dir=$(mktemp -d)
attached=false
cleanup() {
  if "$attached"; then
    hdiutil detach "$mount_dir" >/dev/null || return
  fi
  rmdir "$mount_dir"
}
trap cleanup EXIT

hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mount_dir" "$dmg" >/dev/null
attached=true

apps=("$mount_dir"/*.app)
if [[ ${#apps[@]} -ne 1 || ! -d "${apps[0]}" || -L "${apps[0]}" ]]; then
  echo "Expected exactly one application bundle in the installer." >&2
  exit 1
fi
app=${apps[0]}
plist="$app/Contents/Info.plist"
identifier=$(plutil -extract CFBundleIdentifier raw "$plist")
version=$(plutil -extract CFBundleShortVersionString raw "$plist")
executable=$(plutil -extract CFBundleExecutable raw "$plist")

if [[ "$identifier" != "$2" || "$version" != "$3" ]]; then
  echo "Unexpected bundle identifier or version: $identifier $version" >&2
  exit 1
fi
case "$executable" in
  ""|"."|".."|*/*) echo "Invalid bundle executable name." >&2; exit 1 ;;
esac

binary="$app/Contents/MacOS/$executable"
lipo -verify_arch "$4" "$binary"
codesign --verify --deep --strict "$app"
supervisor="$app/Contents/MacOS/canvasd-agent-shim"
test -f "$supervisor" && test -x "$supervisor" && test ! -L "$supervisor"
lipo -verify_arch "$4" "$supervisor"
codesign --verify --strict "$supervisor"
if [[ -n "$team_id" ]]; then
  codesign --verify --strict -R "$requirement" "$app"
  codesign --verify --strict -R "$requirement" "$supervisor"
fi
if "$check_backup"; then
  bash "$(dirname "$0")/smoke-macos-backup.sh" "$binary"
fi
echo "Verified $identifier $version ($4)."
