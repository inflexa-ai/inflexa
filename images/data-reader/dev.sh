#!/usr/bin/env bash
# The commands of the data reader. Each runs in a container, because the lock of a decoder needs Linux.
#
#   dev.sh lint               the format, the lint rules, and the types
#   dev.sh format             write the format and the simple fixes of the lint rules
#   dev.sh test [args]        the tests, with arguments for pytest
#   dev.sh image              the image that runs: build it, and start it with no rights
#   dev.sh serve <folder>     the reader at 127.0.0.1:8080, and a host that signs grants for the folder at 127.0.0.1:8081
set -euo pipefail
cd "$(dirname "$0")"

check=data-reader-check
build() { docker build --quiet --target check --tag "$check" . >/dev/null; }

case "${1:-}" in
  lint)
    build
    docker run --rm "$check" sh -c 'ruff format --no-cache --check . && ruff check --no-cache . && mypy --cache-dir /tmp/mypy'
    ;;
  format)
    build
    docker run --rm --user "$(id -u):$(id -g)" --volume "$PWD/data_reader:/app/data_reader" --volume "$PWD/tests:/app/tests" \
      "$check" sh -c 'ruff check --no-cache --fix --quiet . ; ruff format --no-cache .'
    ;;
  test)
    build
    docker run --rm "$check" python -m pytest -p no:cacheprovider "${@:2}"
    ;;
  image)
    docker build --quiet --target runtime --tag data-reader . >/dev/null
    reader="$(docker run --detach --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
      --env GRANT_KEYS_URL=http://127.0.0.1:1/keys --publish 127.0.0.1::8080 data-reader)"
    trap 'docker rm --force "$reader" >/dev/null' EXIT
    # The service listens only after its first decoder ran in the lock. An empty request then gets the refusal of the contract.
    if ! curl --silent --show-error --retry 20 --retry-delay 1 --retry-all-errors --json '' \
      "http://$(docker port "$reader" 8080)/read" | grep --fixed-strings '{"error": "bad_request"}'; then
      docker logs "$reader"
      exit 1
    fi
    ;;
  serve)
    folder="$(cd "${2:?the folder with the files}" && pwd)"
    build
    docker run --rm --init --publish 127.0.0.1:8080:8080 --publish 127.0.0.1:8081:8081 \
      --volume "$folder:/files:ro" --env GRANT_KEYS_URL=http://127.0.0.1:8081/keys --env "ORIGINS=${ORIGINS:-}" \
      "$check" sh -c 'python -m tests.host /files "$@" & exec python -m data_reader' host "${@:3}"
    ;;
  *)
    sed -n '2,8s/^# \{0,1\}//p' "$0"
    exit 2
    ;;
esac
