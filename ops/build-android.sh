#!/bin/bash
# Mac operator only. Use a reviewed git archive. Do not expose this command to guests.
set +x
set -euo pipefail
umask 077

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

(( $# >= 3 )) || fail 'Usage: bash build-android.sh INPUT_TAR FLUTTER_SUBDIR OUTPUT_APK [FLUTTER_ARG ...]'
[[ $(uname -s) == Darwin && $EUID != 0 ]] || fail 'Use a non-root Mac build account.'
archive=$1 subdir=$2 output=$3
shift 3
[[ -f $archive ]] || fail 'Input must be a reviewed git archive file.'
[[ -n $subdir && $subdir != /* ]] || fail 'Use a Flutter subdirectory relative to the archive root.'
[[ -n $output && ! -d $output ]] || fail 'Set the output to an APK file path.'
[[ $archive == /* ]] || archive="$PWD/$archive"
[[ $output == /* ]] || output="$PWD/$output"

export PATH="/opt/homebrew/bin:$PATH"
flutter="$(mise where flutter@3.47.2-stable)/bin/flutter"
java=$(mise where java@temurin-17)
sdk=$(mise where android-sdk@22.0)
export JAVA_HOME="$java/Contents/Home" ANDROID_HOME="$sdk" ANDROID_SDK_ROOT="$sdk"

work=$(mktemp -d "${TMPDIR:-/tmp}/android-build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$work/src" "$work/home"
root=$(cd "$work/src" && pwd -P)
COPYFILE_DISABLE=1 tar -xf "$archive" -C "$root"
project=$(cd "$root/$subdir" && pwd -P)
[[ $project == "$root" || $project == "$root/"* ]] || fail 'The Flutter project must be inside the archive.'

# Flutter settings and Studio detection can take priority over the tool environment.
export PUB_CACHE="${PUB_CACHE:-$HOME/.pub-cache}"
export GRADLE_USER_HOME="${GRADLE_USER_HOME:-$HOME/.gradle}"
export HOME="$work/home" XDG_CONFIG_HOME="$work/home" FLUTTER_SUPPRESS_ANALYTICS=true

quiet_flutter() {
  local limit=$1 step=$2 status
  shift
  if /usr/bin/timeout -k 30s "$limit" "$flutter" "$@" >/dev/null 2>&1; then
    return
  else
    status=$?
    printf 'Flutter %s failed (status %s). Output is suppressed.\n' "$step" "$status" >&2
    exit "$status"
  fi
}

cd "$project"
quiet_flutter 2m config --jdk-dir "$JAVA_HOME" --android-sdk "$ANDROID_HOME"
quiet_flutter 30m build apk --debug "$@"

shopt -s nullglob
set -- build/app/outputs/flutter-apk/*-debug.apk
(( $# == 1 )) || fail 'Expected one debug APK in build/app/outputs/flutter-apk.'
install -m 600 "$1" "$output"
