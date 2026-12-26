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
RUN uv sync --locked --no-dev --no-cache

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
COPY --from=public.ecr.aws/awsguru/aws-lambda-adapter:1.1.0@sha256:17cfd08eff1dfea3f6a9a1e9c65fdac80aa4919b6085e746615530f43f57d2f1 /lambda-adapter /opt/extensions/lambda-adapter
USER 65532:65532
EXPOSE 8080
CMD [".venv/bin/python", "-m", "data_reader"]

FROM runtime AS function-amd64
ADD --chmod=755 --checksum=sha256:5ccd1df155e92aa3eb055e60fba492afdebf424626a7983b13a39aa5c2b71616 https://github.com/aws/aws-lambda-runtime-interface-emulator/releases/download/v1.38/aws-lambda-rie-x86_64 /usr/local/bin/aws-lambda-rie
FROM runtime AS function-arm64
ADD --chmod=755 --checksum=sha256:65ade4687c22c308ff7acac6974d088d8aafaadea59e61985a083bad86f921d2 https://github.com/aws/aws-lambda-runtime-interface-emulator/releases/download/v1.38/aws-lambda-rie-arm64 /usr/local/bin/aws-lambda-rie
FROM function-${TARGETARCH} AS function
