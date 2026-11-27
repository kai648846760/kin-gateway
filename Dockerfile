# Control plane and slot driver. All inference helpers are built from the
# repository; no signed or encrypted vendor payload is downloaded.

FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS web
RUN npm install -g pnpm@10
WORKDIR /src/web
COPY web/package.json web/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY web/ ./
RUN pnpm exec vite build

FROM --platform=$BUILDPLATFORM golang:1.25-bookworm AS helpers
ENV CGO_ENABLED=0 GOOS=linux GOARCH=amd64
WORKDIR /src
COPY worker/go.mod worker/go.sum ./worker/
RUN cd worker && go mod download
COPY api-kernel/go.mod api-kernel/go.sum ./api-kernel/
COPY redact/go.mod redact/go.sum ./redact/
RUN cd api-kernel && go mod download && cd ../redact && go mod download
COPY worker/ ./worker/
COPY api-kernel/ ./api-kernel/
COPY redact/ ./redact/
RUN cd worker && go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/kin-worker ./cmd/kin-worker \
  && go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/kin-egress ./cmd/kin-egress \
  && go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/kin-slot-gate ./cmd/kin-slot-gate \
  && cd ../api-kernel && go build -buildvcs=false -trimpath -o /out/kin-api-kernel ./cmd/kin-api-kernel \
  && cd ../redact && go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/kin-redact ./cmd/kin-redact

FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates iptables iproute2 python3 postgresql-client \
  && rm -rf /var/lib/apt/lists/*
COPY --from=docker:27-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /opt/kin-gateway
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
RUN npm install --global --no-fund --no-audit @anthropic-ai/claude-code@2.1.330
COPY src ./src
COPY scripts ./scripts
COPY VERSION CHANGELOG.md ./
COPY docker/kin-os ./docker/kin-os
COPY docker/kin-kvm ./docker/kin-kvm
COPY --from=web /src/web/dist ./web/dist
COPY --from=helpers /out/ /opt/kin-gateway/image-bin/
COPY scripts/docker-entrypoint.sh /usr/local/bin/kin-gateway-entrypoint
RUN chmod 755 /usr/local/bin/kin-gateway-entrypoint /opt/kin-gateway/image-bin/* \
  && rm -f /opt/kin-gateway/src/lib/oauth/auth.js \
  && cp -a /opt/kin-gateway/src/config /opt/kin-gateway/image-config \
  && mkdir -p /opt/kin-gateway/vms /opt/kin-gateway/data /opt/kin-gateway/bin /opt/kin-gateway/share
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    KIN_PROJECT_ROOT=/opt/kin-gateway \
    KIN_DATA_DIR=/opt/kin-gateway/data \
    KIN_EGRESS_BIN=/opt/kin-gateway/bin/kin-egress \
    KIN_WORKER_BIN=/opt/kin-gateway/bin/kin-worker \
    KIN_CLAUDE_BIN=/usr/local/bin/claude \
    KIN_API_KERNEL_BIN=/opt/kin-gateway/bin/kin-api-kernel \
    KIN_REDACT_BIN=/opt/kin-gateway/bin/kin-redact
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/kin-gateway-entrypoint"]
