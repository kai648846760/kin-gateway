FROM archlinux:latest
ENV LANG=C.UTF-8
ENV PATH=/usr/local/lib/nodejs/current/bin:/usr/local/sbin:/usr/local/bin:/opt/kin-agents/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN pacman -Sy --noconfirm --needed ca-certificates curl git tzdata python bash procps-ng nodejs npm \
 && npm install --global --no-fund --no-audit @anthropic-ai/claude-code@2.1.330 \
 && pacman -Scc --noconfirm \
 && (getent group 987 >/dev/null || groupadd -g 987 kincli) \
 && (getent passwd 999 >/dev/null || useradd -u 999 -g 987 -d /home/kincli -m -s /bin/bash kincli) \
 && mkdir -p /home/kincli && chown 999:987 /home/kincli \
 && echo "archlinux" > /etc/kin-os \
 && echo "claude-code=2.1.330" > /etc/kin-claude
# Codex CLI and Antigravity CLI (agy) for Codex / agy slots (kin-worker agent-tui).
# They live in /opt/kin-agents/bin: a running slot mounts its own /usr/local/bin
# (kin-worker + claude), which would hide anything installed there.
# agy is a single binary from Google's release bucket, pinned and checked by sha512.
ARG TARGETARCH
RUN mkdir -p /opt/kin-agents/bin \
 && npm install --global --prefix /opt/kin-agents --no-fund --no-audit @openai/codex@0.172.0 \
 && case "${TARGETARCH:-amd64}" in \
      arm64) agy_url=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-6722198040346624/linux-arm/cli_linux_arm64.tar.gz; \
             agy_sha=03b1ead36217ab57eb10ab7ddeb2957133da12011b8b579786419a35c51a94757a66240af2cbd0e6de20a29020f9c8447d46baf8e812330f3f351e247f3755df ;; \
      *)     agy_url=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.20-6722198040346624/linux-x64/cli_linux_x64.tar.gz; \
             agy_sha=18f3e9fde2aa605762b1b0950915fa6675ec19c2fbc207119ef20b1e8ff02ff6a85e5c7b90e3db44004127dc32bd0b5da717284624d339b7c559a143a30f2f4c ;; \
    esac \
 && curl -fsSL -o /tmp/agy.tgz "$agy_url" \
 && echo "$agy_sha  /tmp/agy.tgz" | sha512sum -c - \
 && tar -xzf /tmp/agy.tgz -C /tmp antigravity \
 && install -m 755 /tmp/antigravity /opt/kin-agents/bin/agy \
 && rm -f /tmp/agy.tgz /tmp/antigravity \
 && printf 'codex=0.172.0\nagy=1.5.20\n' > /etc/kin-agents
WORKDIR /home/kincli
USER 999:987
CMD ["sleep", "infinity"]
