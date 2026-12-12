# The pinned build container for the release binding and the checked-in
# release folder (packages/chat-crypto/release/): build-release.sh builds
# this image and runs itself inside it. Every input is pinned:
#
# - the base image by its linux/amd64 manifest digest (Debian trixie with
#   rustup and Rust 1.99.1, the version ../rust-toolchain.toml names);
# - Debian packages from snapshot.debian.org at a fixed timestamp (apt
#   checks the snapshot's signatures with the image's Debian keyring), at
#   exact versions;
# - the Rust components and the wasm32 target from the 1.99.1 channel
#   manifest (rustup checks each download's sha256 against it);
# - Node, binaryen and wasm-pack as release archives checked against sha256;
# - the wasm-bindgen CLI with `cargo install --locked` at an exact version
#   (crates.io's checksums and the CLI's own lockfile pin it).
#
# Built for linux/amd64, the CI runners' platform: on an Apple-silicon Mac
# it runs under emulation. Nothing here reads a build context: build it from
# stdin (`docker build - < Dockerfile`), as build-release.sh does.
FROM rust:1.99.1-slim-trixie@sha256:e97df055c54a05160e7c67ba3b2963de6ddb95903911baf8922dbcd1b394f698

ENV LC_ALL=C.UTF-8 \
    TZ=UTC \
    SOURCE_DATE_EPOCH=0

# clang compiles ring's wasm32 C (its version is in the module's producers
# section and BUILD-INFO); git clones the pinned upstream commits; perl
# provides shasum (lib.sh, build.sh); curl and xz fetch and unpack the
# archives below.
RUN rm -f /etc/apt/sources.list.d/* \
 && echo 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/20261201T000000Z trixie main' >/etc/apt/sources.list \
 && apt-get -o Acquire::Check-Valid-Until=false update \
 && apt-get install -y --no-install-recommends \
      clang=1:19.0-63 clang-19=1:19.1.7-3+b1 \
      git=1:2.47.3-0+deb13u1 \
      perl=5.40.1-6+deb13u1 \
      curl=8.14.1-2+deb13u7 \
      xz-utils=5.8.1-1+deb13u2 \
      ca-certificates=20250419+deb13u1 \
 && rm -rf /var/lib/apt/lists/*

# rust-toolchain.toml's components and target, so that rustup downloads
# nothing when the build starts.
RUN rustup component add --toolchain 1.99.1 rustfmt clippy llvm-tools \
 && rustup target add --toolchain 1.99.1 wasm32-unknown-unknown

# Node 22 (Babel in build.sh; TypeScript for packages/chat-crypto).
ARG NODE_VERSION=22.24.0
ARG NODE_SHA256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
RUN curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && mkdir /opt/node && tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 \
 && rm /tmp/node.tar.xz

# binaryen's wasm-opt, version 133 exactly (build.sh refuses another); the
# same archive and sha256 as .github/workflows/matrix-crypto.yml.
ARG BINARYEN=version_133
ARG BINARYEN_SHA256=2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489
RUN curl -fsSL -o /tmp/binaryen.tar.gz "https://github.com/WebAssembly/binaryen/releases/download/${BINARYEN}/binaryen-${BINARYEN}-x86_64-linux.tar.gz" \
 && echo "${BINARYEN_SHA256}  /tmp/binaryen.tar.gz" | sha256sum -c - \
 && mkdir /opt/binaryen && tar -xzf /tmp/binaryen.tar.gz -C /opt/binaryen --strip-components=1 \
 && rm /tmp/binaryen.tar.gz

# wasm-pack 0.14.0 (it runs cargo and the wasm-bindgen CLI; it writes no
# bytes of its own into the module). The project publishes no checksum: this
# sha256 is of the release archive as first fetched for this file.
ARG WASM_PACK_VERSION=0.14.0
ARG WASM_PACK_SHA256=278a8d668085821f4d1a637bd864f1713f872b0ae3a118c77562a308c0abfe8d
RUN curl -fsSL -o /tmp/wasm-pack.tar.gz "https://github.com/rustwasm/wasm-pack/releases/download/v${WASM_PACK_VERSION}/wasm-pack-v${WASM_PACK_VERSION}-x86_64-unknown-linux-musl.tar.gz" \
 && echo "${WASM_PACK_SHA256}  /tmp/wasm-pack.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/wasm-pack.tar.gz -C /usr/local/bin --strip-components=1 "wasm-pack-v${WASM_PACK_VERSION}-x86_64-unknown-linux-musl/wasm-pack" \
 && rm /tmp/wasm-pack.tar.gz

# The wasm-bindgen CLI at the version wasm-binding/Cargo.lock resolves, as
# build.sh installs it (`cargo install --locked`). build-release.sh copies it
# to where build.sh looks; if Cargo.lock moves to another version, build.sh
# installs that one itself (and the release manifest records it).
ARG WASM_BINDGEN_VERSION=0.2.130
RUN CARGO_HOME=/tmp/cargo-install cargo install --quiet --locked --root "/opt/wasm-bindgen-cli-${WASM_BINDGEN_VERSION}" \
      wasm-bindgen-cli --version "=${WASM_BINDGEN_VERSION}" \
 && rm -rf /tmp/cargo-install

# rust-src: the standard library's Cargo.lock and its vendored crates.io
# crates, which third-party-notices.mjs reads to list and reproduce the
# licences of the standard library linked into the module (from the same
# channel manifest as the components above). Moved out of the sysroot to
# /opt/rust-src: where rustc finds it (lib/rustlib/src/rust), it maps the
# standard library's paths in the module to that local copy instead of
# /rustc/<commit>, which changed the module's bytes (5,379,942 bytes against
# 5,378,121 without it, the same sources); out of its sight, the build is as
# without the component.
RUN rustup component add --toolchain 1.99.1 rust-src \
 && mv "$(rustc +1.99.1 --print sysroot)/lib/rustlib/src/rust" /opt/rust-src \
 && rmdir "$(rustc +1.99.1 --print sysroot)/lib/rustlib/src"

ENV PATH=/opt/node/bin:/opt/binaryen/bin:$PATH
