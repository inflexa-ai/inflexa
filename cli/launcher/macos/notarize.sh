#!/bin/bash
# Submits one file to the Apple notary service and waits for the result. It exits 1 unless Apple
# accepts the file. It prints the notary log also on success, and each issue in the log becomes an
# annotation of the job, because Apple tells the developer to read the warnings of each log.
#
# The first submissions of a new team can stay "In Progress" for a day or more. The submission id
# goes to the log before the wait, so that a person can follow a submission that outlives the job
# with `xcrun notarytool info <id>` and need not submit it again.
#
#   notarize.sh <file>   with NOTARY_KEY (path of the .p8), NOTARY_API_KEY_ID, NOTARY_API_ISSUER_ID
set -euo pipefail
# The runner reads stdout and stderr in separate queues, thus a stop-commands block on one stream
# could cover a command on the other. One stream keeps the write order.
exec 2>&1

auth=(--key "$NOTARY_KEY" --key-id "$NOTARY_API_KEY_ID" --issuer "$NOTARY_API_ISSUER_ID")
errors=$(mktemp)
trap 'rm -f "$errors"' EXIT

# The runner reads a line that starts with "::", also after spaces, as a workflow command. Text
# from notarytool goes between stop-commands markers with a random token, thus the runner reads
# none of it as a command.
token=$(uuidgen)
show() {
  echo "::stop-commands::$token"
  printf '%s\n' "$1"
  echo "::$token::"
}

# Runs notarytool with stderr in a file. When the call fails, the file goes to stderr, outside the
# output that the caller captures.
notary() {
  xcrun notarytool "$@" "${auth[@]}" 2>"$errors" || {
    show "$(cat "$errors")" >&2
    return 1
  }
}

submitted=$(notary submit "$1" --no-wait --output-format json) || {
  echo "::error::The notary service refused the submission of $1"
  exit 1
}
show "$submitted"
id=$(jq -r '.id // empty' <<<"$submitted" 2>/dev/null || true)
[ -n "$id" ] || { echo "::error::The notary service gave no submission id for $1"; exit 1; }
echo "Notary submission id for $1: $id"

# The exit status of wait differs between versions of notarytool, thus the status comes from info.
waited=$(xcrun notarytool wait "$id" "${auth[@]}" --timeout 45m 2>&1) || true
show "$waited"
info=$(notary info "$id" --output-format json)
show "$info"
status=$(jq -r .status <<<"$info")
if [ "$status" = "In Progress" ]; then
  echo "::error::The notary service did not finish submission $id in 45 minutes. Do not submit again: run xcrun notarytool info $id until it is Accepted."
  exit 1
fi

# The annotation of each issue is one line, thus it cannot start a second workflow command.
log=$(notary log "$id")
show "$log"
jq -r '.issues // [] | .[]
  | "::\(if .severity == "error" then "error" else "warning" end)::notary log of \(.path // "?"): \(.message)"
  | gsub("[\r\n]"; " ")' <<<"$log"
[ "$status" = Accepted ]
