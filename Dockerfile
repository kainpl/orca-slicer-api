FROM node:26-bookworm AS build

ARG ORCA_VERSION=2.5.5
ARG TARGETARCH

WORKDIR /app

# OrcaSlicer publishes official Ubuntu 24.04 AppImages for both architectures.
# GitHub's release downloads answer 504 at times, for minutes; the retries
# here and on the profile checkout below ride that out (the blobless clone
# fetches the profile files in `sparse-checkout set`, so both are retried). The AppImages since OrcaSlicer 2.5.0 / BambuStudio 02.09
# unpack with 700 directories; chmod opens them so the image runs as a
# non-root user, and the checks stop a build that would not, or that
# extracted no slicer.
RUN set -eu; \
    case "$TARGETARCH" in \
        amd64) ARCH_SUFFIX="" ;; \
        arm64) ARCH_SUFFIX="_aarch64" ;; \
        *) echo "Unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fL --retry 10 --retry-all-errors --retry-delay 30 -o orca.AppImage "https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v${ORCA_VERSION}/OrcaSlicer_Linux_AppImage_Ubuntu2404${ARCH_SUFFIX}_V${ORCA_VERSION}.AppImage"; \
    chmod +x orca.AppImage; \
    ./orca.AppImage --appimage-extract > /dev/null; \
    rm orca.AppImage; \
    chmod -R a+rX squashfs-root; \
    if [ -n "$(find squashfs-root -type d ! -perm -o=rx)" ]; then \
        echo "ERROR: squashfs-root has directories other users cannot enter" >&2; \
        exit 1; \
    fi; \
    if [ ! -x squashfs-root/AppRun ]; then \
        echo "ERROR: the extracted AppImage has no AppRun" >&2; \
        exit 1; \
    fi

# Orca 2.5+ ships packed .opc caches instead of preset JSON. The wrapper's
# inheritance resolver needs the JSON from the SAME release, separately from
# the CLI's untouched cache. Sparse checkout avoids downloading other vendors.
#
# Two trees are taken: the vendor's (BBL) and OrcaSlicer's filament library
# (OrcaFilamentLibrary, the "... @System" presets), which the wrapper lists
# and resolves for printers the vendor ships no preset of that filament for.
# The library is found as the folder BESIDE the vendor's tree, so the two
# must stay siblings under /app/bundled-profiles. The `test -s` lines fail the
# build if upstream moves either tree, instead of producing an image that
# silently lists nothing.
RUN set -eu; \
    for attempt in 1 2 3 4 5 6; do \
        rm -rf /tmp/orca-source; \
        git clone --depth 1 --filter=blob:none --sparse --branch "v${ORCA_VERSION}" \
            https://github.com/OrcaSlicer/OrcaSlicer.git /tmp/orca-source \
        && git -C /tmp/orca-source sparse-checkout set \
            resources/profiles/BBL resources/profiles/OrcaFilamentLibrary \
        && break; \
        if [ "$attempt" = 6 ]; then exit 1; fi; \
        sleep 30; \
    done; \
    mkdir -p /app/bundled-profiles; \
    cp /tmp/orca-source/resources/profiles/BBL.json /app/bundled-profiles/; \
    cp -r /tmp/orca-source/resources/profiles/BBL /app/bundled-profiles/; \
    cp /tmp/orca-source/resources/profiles/OrcaFilamentLibrary.json /app/bundled-profiles/; \
    cp -r /tmp/orca-source/resources/profiles/OrcaFilamentLibrary /app/bundled-profiles/; \
    test -s /app/bundled-profiles/BBL/machine/fdm_machine_common.json; \
    test -s /app/bundled-profiles/OrcaFilamentLibrary/filament/base/fdm_filament_common.json; \
    rm -rf /tmp/orca-source

COPY package*.json ./

RUN npm ci

COPY . .

# GET /health names the commit this image is built from. A build from a git
# address has .git only with the build argument BUILDKIT_CONTEXT_KEEP_GIT_DIR=1
# (BamDude's compose file passes it); without .git no commit is named.
RUN npm run build \
	&& { git rev-parse HEAD > dist/src/commit || rm -f dist/src/commit; }

# The runtime stage copies node_modules as it is, so drop the build, lint and
# test toolchain (tsc, eslint, vitest, vite) first: the API runs on the
# production dependencies alone (bambuddy#3530).
RUN npm prune --omit=dev

FROM ubuntu:24.04

# NodeSource's nodejs package bundles npm. The image runs only
# "node app/dist/index.js", so it comes out: less to scan and to patch
# (bambuddy#3530). test_e2e.sh starts vitest with node for the same reason.

RUN apt-get update \
	&& apt-get upgrade -y \
	&& apt-get install -y --no-install-recommends \
	curl ca-certificates gnupg \
	&& mkdir -p /etc/apt/keyrings \
	&& curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
	&& echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_26.x nodistro main" | tee /etc/apt/sources.list.d/nodesource.list \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends \
	nodejs \
	libgl1 libgl1-mesa-dri libegl1 libopengl0 libglu1-mesa \
	libsm6 libice6 libmspack0 \
	libgtk-3-0 \
	libgstreamer1.0-0 libgstreamer-plugins-base1.0-0 \
	libwebkit2gtk-4.1-0 \
	&& update-ca-certificates \
	&& rm -rf /usr/lib/node_modules/npm /usr/bin/npm /usr/bin/npx \
	&& rm -rf /var/lib/apt/lists/*


COPY --from=build /app/dist/src /app/dist
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/squashfs-root /app/squashfs-root
COPY --from=build /app/bundled-profiles /app/bundled-profiles

ENV PORT=3000
ENV ORCASLICER_PATH=/app/squashfs-root/AppRun
ENV BUNDLED_PROFILES_PATH=/app/bundled-profiles/BBL
ENV DATA_PATH=/app/data
ENV NODE_ENV=production
# Which slicer this image wraps. The wrapper itself is slicer-agnostic;
# tests use this to skip coverage that only applies to one of them.
ENV SLICER_FLAVOR=orca

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
	CMD curl -f http://localhost:3000/health || exit 1

CMD ["node", "app/dist/index.js"]
