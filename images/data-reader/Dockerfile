# The data reader. `runtime` is the image that runs. `check` adds the tools and the tests, `function` adds the emulator of AWS Lambda, and
# nothing ships these two.

FROM python:3.13-slim-bookworm@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7 AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends libseccomp2 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS packages
COPY --from=ghcr.io/astral-sh/uv:0.13.3@sha256:bee0a2a458fd956c5df7b8b4c5fed2257b0af34866e3da7b51db0be3acb375d1 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
COPY pyproject.toml uv.lock ./
# The tests of scipy take 17 MB, and nothing here runs them.
RUN uv sync --locked --no-dev --no-cache \
 && find .venv/lib/python3.13/site-packages/scipy -type d -name tests -prune -exec rm -r {} +

FROM packages AS check
RUN uv sync --locked --no-cache
COPY data_reader ./data_reader
COPY tests ./tests
ENV PATH=/app/.venv/bin:$PATH PYTHONDONTWRITEBYTECODE=1
USER 65532:65532

FROM base AS runtime
COPY --from=packages /app/.venv ./.venv
COPY data_reader ./data_reader
RUN .venv/bin/python -m compileall -q data_reader
# AWS Lambda starts each file of this folder, and this one gives the calls of a function to the port. Nothing else reads the folder.
# It is version 1.1.0, from the first image that we published. Its own registry refuses downloads of shared addresses, see the README.
COPY --from=ghcr.io/inflexa-ai/data-reader:20261226-dbf8715@sha256:f593d3a16536bdfc2e7dbada7957a5f4bb7ae0f1afcd77bda0ebab01c8e7a6c2 /opt/extensions/lambda-adapter /opt/extensions/lambda-adapter
# The files of the upstream image public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0, for amd64 and for arm64.
RUN sha256sum /opt/extensions/lambda-adapter \
 | grep -E '^(358b36689e564ba479aba244916ba5226e18d7d01f4bf6bf164088552a71c40d|317590a03cf57b695c2075c6f42c01cc22ce50d5eb21d6b7ca844cba0403dedc) '
USER 65532:65532
EXPOSE 8080
CMD [".venv/bin/python", "-m", "data_reader"]

FROM runtime AS function-amd64
ADD --chmod=755 --checksum=sha256:5ccd1df155e92aa3eb055e60fba492afdebf424626a7983b13a39aa5c2b71616 https://github.com/aws/aws-lambda-runtime-interface-emulator/releases/download/v1.38/aws-lambda-rie-x86_64 /usr/local/bin/aws-lambda-rie
FROM runtime AS function-arm64
ADD --chmod=755 --checksum=sha256:65ade4687c22c308ff7acac6974d088d8aafaadea59e61985a083bad86f921d2 https://github.com/aws/aws-lambda-runtime-interface-emulator/releases/download/v1.38/aws-lambda-rie-arm64 /usr/local/bin/aws-lambda-rie
FROM function-${TARGETARCH} AS function
