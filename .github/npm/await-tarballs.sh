#!/usr/bin/env bash
# Waits until the npm registry serves the tarball of each named package:
#
#   .github/npm/await-tarballs.sh 0.1.0 inflexa-linux-x64 inflexa-linux-arm64
#
# The registry lists a version before it serves the tarball, so `npm view`
# proves nothing here: npm skips an optional dependency whose tarball gives a
# 404, and the install has no binary. AWAIT_UNTIL is the end of the wait in
# epoch seconds, so more than one call can share one limit. The default is 30
# minutes from now.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "usage: await-tarballs.sh <version> <package>..." >&2
  exit 2
fi
version="$1"
shift
until_epoch="${AWAIT_UNTIL:-$(($(date +%s) + 1800))}"

for name in "$@"; do
  url="https://registry.npmjs.org/@inflexa-ai/$name/-/$name-$version.tgz"
  # One byte of a GET, because npm sends a GET too. A server can ignore the range and answer 200.
  until status=$(curl -sL --proto '=https' --max-time 20 -r 0-0 -o /dev/null -w '%{http_code}' "$url") && [[ "$status" = 20[06] ]]; do
    if (($(date +%s) >= until_epoch)); then
      echo "::error::npm does not serve $url (last status: ${status:-none})"
      exit 1
    fi
    sleep 10
  done
  echo "npm serves $name@$version"
done
