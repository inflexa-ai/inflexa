#!/usr/bin/env bash
# The commands of the data reader. Each runs in a container, because the lock of a decoder needs Linux.
#
#   dev.sh lint               the format, the lint rules, and the types
#   dev.sh format             write the format and the simple fixes of the lint rules
#   dev.sh test [args]        the tests, with arguments for pytest
#   dev.sh image              the image that runs: build it, and start it with no rights, as a service and as a function of AWS Lambda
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
    # A worker with the largest pictures needs about 1 GiB, and its reader the same, thus a machine with many cores gets no more workers.
    docker run --rm "$check" python -m pytest -p no:cacheprovider --numprocesses auto --maxprocesses 4 --dist worksteal "${@:2}"
    ;;
  image)
    docker build --quiet --target runtime --tag data-reader . >/dev/null
    docker build --quiet --target function --tag data-reader-function . >/dev/null
    # <port> <path> <body> <expected answer> <arguments of docker run>. The service listens only after its first decoder ran.
    # A request with no grant then gets the refusal of the contract. A container permits the lock, thus the log says nothing of it.
    refuses() (
      reader="$(docker run --detach --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
        --env GRANT_KEYS_URL=http://127.0.0.1:1/keys --publish "127.0.0.1::$1" "${@:5}")"
      trap 'docker rm --force "$reader" >/dev/null' EXIT
      port="$(docker port "$reader" "$1")"
      answer="$(curl --silent --show-error --max-time 10 --retry 20 --retry-delay 1 --retry-all-errors --json "$3" --write-out ' %{http_code}' \
        "http://$port$2" | tr '\0' '|')" || true
      echo "$answer"
      # shellcheck disable=SC2053 # The expected answer is a pattern.
      if [[ $answer != $4 || $(docker logs "$reader" 2>&1) == *"without the lock"* ]]; then
        docker logs "$reader"
        exit 1
      fi
    )
    refuses 8080 /read '' '{"error": "bad_request"} 400' data-reader
    # The emulator gives the status and the headers of a stream as JSON, then 8 zero bytes, which are `|` here, and then the body.
    refuses 9000 /2015-03-31/functions/function/invocations @tests/fixtures/function-call.json \
      '{"statusCode":400,*}||||||||{"error": "bad_request"} 200' --env AWS_LWA_INVOKE_MODE=response_stream --entrypoint aws-lambda-rie \
      data-reader-function --runtime-interface-emulator-address 0.0.0.0:9000 .venv/bin/python -m data_reader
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
