# Tool layer shared by the test and runtime stages.
# imagemagick provides `convert`, used to rewrite TIFFs (ExifTool cannot strip
# TIFF IFD0 tags). qpdf rebuilds PDFs after ExifTool so the incremental-update
# remnants (the original, recoverable metadata bytes) physically disappear.
# ExifTool is pinned from the official upstream tag: Debian bookworm ships
# 12.57, which cannot read ADTS AAC ("Unknown file type"). The pinned version
# matches what the test suite runs against.
# libarchive-zip-perl (Archive::Zip) is required, not optional: without it
# ExifTool types OOXML/ODF documents as plain ZIP and reports none of their
# XML metadata, silently weakening post-clean validation. libio-string-perl
# (IO::String) covers the same decoding when ExifTool reads from a pipe.
FROM node:26-bookworm-slim AS tools
ENV EXIFTOOL_VERSION=13.64
ENV EXIFTOOL_SHA256=6ed24bfbe1ce38d0e7800f8e4132f9bfce2a29f4256d924d0458f59fd64b513a
ENV EXIFTOOL_PATH=/opt/exiftool/exiftool
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl perl libarchive-zip-perl libio-string-perl ffmpeg imagemagick qpdf \
  && curl -fsSL "https://github.com/exiftool/exiftool/archive/refs/tags/${EXIFTOOL_VERSION}.tar.gz" -o /tmp/exiftool.tar.gz \
  && echo "${EXIFTOOL_SHA256}  /tmp/exiftool.tar.gz" | sha256sum -c - \
  && mkdir -p /opt/exiftool \
  && tar -xzf /tmp/exiftool.tar.gz -C /opt/exiftool --strip-components=1 \
  && rm /tmp/exiftool.tar.gz \
  && /opt/exiftool/exiftool -ver \
  && perl -MArchive::Zip -MIO::String -e 1 \
  && apt-get purge -y curl \
  && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/*

FROM tools AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsup.config.ts vitest.config.ts ./
COPY src ./src
COPY tests ./tests
RUN npm run typecheck && npm test && npm run build

# `docker build --target test .` runs the integration suite against the exact
# tool versions the runtime image ships.
FROM build AS test
RUN npm run test:integration

# `docker build --target c2pa .` proves C2PA / Content Credentials removal with
# real manifests: pinned public c2pa-rs fixtures (SHA-256 checked), formats signed
# with the c2pa-rs test certificate, pinned c2patool, and the same
# ExifTool/qpdf/ffmpeg/ImageMagick as the runtime. Needs network at build time.
FROM build AS c2pa
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl python3 \
  && rm -rf /var/lib/apt/lists/*
COPY scripts/c2pa ./scripts/c2pa
RUN OUT=/tmp/ffc2pa ./scripts/c2pa/fetch-fixtures.sh
RUN RUN_C2PA_INTEGRATION=1 C2PA_FIXTURES=/tmp/ffc2pa npx vitest run tests/integration/c2pa-removal.test.ts

FROM build AS prod-deps
RUN npm prune --omit=dev

FROM tools AS runtime
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE ./
RUN useradd --create-home --shell /usr/sbin/nologin freshfile
USER freshfile
# Mount files at /data: docker run --rm -v "$PWD:/data" <image> clean photo.jpg
WORKDIR /data
ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["--help"]
