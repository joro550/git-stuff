# syntax=docker/dockerfile:1

# ---- build the Svelte frontend ---------------------------------------------------------------
# The output (HTML/JS/CSS) is the same for every CPU, so always build it natively on the build
# machine. Running npm/Node under QEMU emulation for other platforms (e.g. linux/arm64 on an
# amd64 CI runner) is slow and can crash with "Illegal instruction".
FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY vite.config.js ./
COPY web ./web
RUN npm run build

# ---- runtime: the server has no npm dependencies, just Node + git ----------------------------
FROM node:22-alpine

# git (+ ssh for git@ remotes, gnupg for signed commits), tini to forward signals to node.
# bash + coreutils: repository hooks (husky, pre-commit, lint-staged, ...) and credential helpers
# are often bash scripts using GNU tools; Alpine only has busybox sh, so pushes and commits failed.
RUN apk add --no-cache git git-lfs openssh-client gnupg tini ca-certificates bash coreutils \
 # Mounted repositories are owned by the host user, not the container user; trust them.
 && git config --system --add safe.directory '*' \
 # Git LFS filters for every repository (large files are downloaded on checkout/pull).
 && git lfs install --system --skip-repo \
 # Settings and a home folder that work for any --user (UID) the container is run as.
 && mkdir -p /data /repos \
 && chmod 0777 /data \
 # The base image's "node" user (UID 1000) has its home elsewhere; the entrypoint registers
 # whichever UID we run as with home /data instead (needed by ssh).
 && deluser --remove-home node \
 && chmod 0666 /etc/passwd

WORKDIR /app
COPY package.json ./
COPY bin ./bin
COPY src ./src
COPY --from=build /app/public ./public
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/gitstuff-entrypoint
# Builds from a Windows checkout may carry CRLF line endings, which break the #!/bin/sh line.
RUN sed -i 's/\r$//' /usr/local/bin/gitstuff-entrypoint

ENV NODE_ENV=production \
    HOME=/data \
    GITSTUFF_HOME=/data \
    GITSTUFF_WORKSPACE=/repos \
    GITSTUFF_HOST=0.0.0.0 \
    GITSTUFF_PORT=4567 \
    GITSTUFF_NO_OPEN=1 \
    # No terminal to answer "trust this host key?": trust on first use (like `ssh -o accept-new`).
    # Recorded in /data because a mounted ~/.ssh is usually read-only.
    GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/data/.ssh_known_hosts"

# Default to UID/GID 1000 (the usual first user on Linux). Override with --user "$(id -u):$(id -g)"
# so commits and files written to your repositories are owned by you.
USER 1000:1000

EXPOSE 4567
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.GITSTUFF_PORT || 4567) + '/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

LABEL org.opencontainers.image.title="gitstuff" \
      org.opencontainers.image.description="A web UI for Git: history, stacks, PR reviews (GitHub, GitLab, Azure DevOps), worktrees, file history player, undo and more" \
      org.opencontainers.image.licenses="MIT"

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/gitstuff-entrypoint"]
