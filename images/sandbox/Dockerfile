# The thin sandbox image: the execution boundary on the barebone runtime image.
# R, Python, and the tools come from /opt/env and /opt/tools, mounted read-only.
#
# Build from the root of the repository. The server, the hooks, and the
# entrypoint come from images/sandbox-base/, thus the two images share them:
#   docker build -f images/sandbox/Dockerfile -t sandbox:local .
# `check.py` builds the image and proves it. It uses the stages `check-env` and
# `server-tests`, and nothing ships them.

FROM ghcr.io/inflexa-ai/runtime@sha256:9f7199417fbb53066ecc1466b32301b062968c8741880a08a7ab6dfc25f528a6 AS runtime

FROM golang:1.27-bookworm@sha256:69a7b9788769bec032d238959b61854e9ae87f57be9029ec04e9885fabf99195 AS server-builder
WORKDIR /build
COPY images/sandbox-base/server/go.mod images/sandbox-base/server/go.sum ./
RUN go mod download
COPY images/sandbox-base/server/*.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /sandbox-server .

FROM server-builder AS server-tests
RUN CGO_ENABLED=0 GOOS=linux go test -c -o /server.test .

# The hook loads into each process of the sandbox. This stage starts from the
# runtime image, thus the C library of the compiler is the one of the sandbox.
FROM runtime AS provtrack-builder
USER 0:0
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev
COPY images/sandbox-base/provenance/provtrack.c /build/provtrack.c
RUN gcc -shared -fPIC -O2 -pthread -fstack-protector-strong -Wformat -Wformat-security -o /provtrack.so /build/provtrack.c -ldl

FROM runtime AS check-env
USER 0:0
COPY --from=ghcr.io/prefix-dev/pixi:0.86.0@sha256:6cfb5a02a0574a627495fd4b31e639342f8888d4fd54430072e09307c10f8a50 /usr/local/bin/pixi /usr/local/bin/pixi
COPY images/sandbox/check/pixi.toml images/sandbox/check/pixi.lock /src/

FROM runtime AS sandbox
LABEL org.opencontainers.image.source="https://github.com/inflexa-ai/inflexa" \
      org.opencontainers.image.description="Inflexa sandbox: the exec server, the provenance hooks, the egress firewall, and a headless browser on ghcr.io/inflexa-ai/runtime"
USER 0:0

# kaleido of /opt/env draws a static figure through this browser.
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium-headless-shell \
    && rm -rf /var/lib/apt/lists/*
ENV BROWSER_PATH=/usr/bin/chromium-headless-shell

# A COPY with --chmod gives its mode also to a folder that it makes. A folder
# with the mode 0644 hides the hooks from the workload, and the server then
# records no provenance and reports no error. Thus /opt/provenance exists first.
RUN apt-get update \
    && apt-get install -y --no-install-recommends iptables \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0755 /opt/provenance \
    && install -d -m 0755 -o 1000 -g 1000 /workspace

COPY --from=server-builder --chmod=0755 /sandbox-server /usr/local/bin/sandbox-server
COPY --chmod=0755 images/sandbox-base/sandbox-entrypoint.sh /usr/local/bin/sandbox-entrypoint.sh
COPY --chmod=0644 images/sandbox-base/inflexa-seed-caches.sh /usr/local/lib/inflexa-seed-caches.sh
COPY --from=provtrack-builder --chmod=0644 /provtrack.so /opt/provenance/provtrack.so
COPY --chmod=0644 images/sandbox-base/provenance/sitecustomize.py images/sandbox-base/provenance/Rprofile.site /opt/provenance/

WORKDIR /workspace
# Docker starts the container as root for the firewall, and the entrypoint then
# drops to this user. Kubernetes starts it as this user.
USER 1000:1000
EXPOSE 8765
ENTRYPOINT ["/usr/local/bin/sandbox-entrypoint.sh"]
