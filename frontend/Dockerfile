# Build from the repository root: `docker build -f frontend/Dockerfile .`
# (docker-compose.yml does the same). The image needs the frontend plus the
# one sibling directory production code reaches through a tsconfig `paths`
# alias: `@mike/contracts` -> /packages/contracts, the brand that
# next.config.ts reads from /packages/brand, and the browser crypto release
# that scripts/copy-chat-crypto.mjs checks and copies from
# /packages/chat-crypto/release. Nothing else. `next build`
# type-checks tsconfig.build.json, which leaves test files -- and their
# imports of shared fixtures and add-in sources -- out of the image.
#
# A new outside dependency needs a COPY here and a tsconfig alias that
# resolves to the same path; frontend/src/__tests__/architecture.test.ts
# checks that the two agree, and .github/workflows/docker-images.yml builds
# this file in CI so a miss fails the pull request, not the next fresh install.
FROM node:22-slim

WORKDIR /app
COPY frontend/package*.json ./
# onnxruntime-node (under @huggingface/transformers) would otherwise download
# its CUDA provider tarball from GitHub on linux-x64, with no checksum, and
# unpack it with node-tar 7 (allowlisted in scripts/audit-allowlist.json).
# The app never loads onnxruntime-node: voice runs on onnxruntime-web in the
# browser. `skip` is the value its script/install.js reads.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN npm ci
COPY frontend/ ./
COPY packages/contracts /packages/contracts
COPY packages/brand /packages/brand
# The browser crypto release. `npm run build`'s prebuild step
# (scripts/copy-chat-crypto.mjs) checks every file against its manifest and
# copies it into src/vendor/chat-crypto; a changed, missing or extra file
# fails the image build. ../packages from /app is /packages, as on a laptop.
COPY packages/chat-crypto/release /packages/chat-crypto/release

# Browser-side Sentry DSN (optional). Inlined by next build, so it must be
# present here rather than at container start. See docs/observability.md.
ARG NEXT_PUBLIC_SENTRY_DSN=
ARG NEXT_PUBLIC_SENTRY_DISABLED=
ARG NEXT_PUBLIC_SENTRY_INSTALL=
ARG NEXT_PUBLIC_SENTRY_ENVIRONMENT=
ARG NEXT_PUBLIC_SENTRY_RELEASE=
# The vault's sealing-key fingerprint, pinned so the browser refuses any
# other key the backend might offer (src/app/lib/vault/seal.ts). Empty: not
# pinned.
ARG NEXT_PUBLIC_VAULT_SEAL_KEY_SHA256=
# The commit this image was built from; the release tag when no explicit
# release is given, for the browser bundle (inlined) and the Next server.
ARG GIT_SHA=
ENV NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN \
    NEXT_PUBLIC_SENTRY_DISABLED=$NEXT_PUBLIC_SENTRY_DISABLED \
    NEXT_PUBLIC_SENTRY_INSTALL=$NEXT_PUBLIC_SENTRY_INSTALL \
    NEXT_PUBLIC_SENTRY_ENVIRONMENT=$NEXT_PUBLIC_SENTRY_ENVIRONMENT \
    NEXT_PUBLIC_SENTRY_RELEASE=$NEXT_PUBLIC_SENTRY_RELEASE \
    NEXT_PUBLIC_VAULT_SEAL_KEY_SHA256=$NEXT_PUBLIC_VAULT_SEAL_KEY_SHA256 \
    NEXT_PUBLIC_GIT_SHA=$GIT_SHA \
    GIT_SHA=$GIT_SHA

RUN npm run build

ENV NODE_ENV=production
EXPOSE 3000
CMD ["npm", "start"]
