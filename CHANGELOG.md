# Changelog

## 1.3.1 — 2026-12-07

First npm release of the C2PA work: **1.3.0 was never published to npm**
(its npm publish failed), so 1.3.1 contains everything from 1.3.0 below plus:

### Fixed
- **PDF:** the `/C2PA` marked-content wrapper (`BDC`/`EMC`) and its `/MC1`
  property entry are removed from content streams; an empty `EmbeddedFiles`
  name tree left behind after removing the manifest is dropped too. The
  verifier now rejects any remaining `/C2PA` tag.
- **AVIF/HEIF:** the `hdlr` handler name is cleared.
- **MOV:** cleaned in place, so variable-frame-rate MOV files are no longer
  rejected; a remux that would change the frame count is refused.
- **M4A:** the gapless playback offset is preserved as an edit list.

### Changed
- Releases are published to npm via Trusted Publishing (GitHub OIDC) with
  provenance; no long-lived npm token.

## 1.3.0 — 2026-12-06 (not published to npm)

### Added
- **C2PA / Content Credentials removal** on every path (CLI, library, Docker,
  freshfile.io server and browser cleaners): JPEG APP11/JUMBF (multi-segment,
  after-EOI), PNG `caBX`, WebP/WAV `C2PA`, ISO-BMFF C2PA `uuid` box
  (MP4/MOV/HEIC/AVIF/M4A), TIFF tag `0xcd41`, GIF, MP3/FLAC, SVG, XMP
  `dcterms:provenance`.
- **Fail-closed provenance verifier** (`findProvenanceResidue`,
  `hasProvenanceResidue`, `assertNoProvenanceResidue`; exported from `freshfile`
  and `freshfile/browser`). Any C2PA residue after cleaning throws
  `CleaningFailedError` with the new category **`provenance_residue`** instead of
  delivering the file.
- C2PA regression suite with real c2pa-rs fixtures and c2patool, run in CI
  (`docker build --target c2pa .`).

### Changed
- **PDF:** C2PA associated files (`/AF` → `/AFRelationship /C2PA_Manifest`,
  `application/c2pa` attachments), `/C2PA` keys and all XMP `/Metadata` streams
  are removed via qpdf before ExifTool, followed by the existing full rewrite.
- **TIFF:** the C2PA tag is removed before the ImageMagick rewrite (ImageMagick
  previously refused such TIFFs); ICC profile and pixels are preserved.
- ExifTool `JUMBF`, `CBOR` and `JSON` groups count as sensitive metadata.
- `CleaningFailedError` now lives in a browser-safe module and is also exported
  from `freshfile/browser`.

### Limits
- Invisible watermarks / soft bindings (TrustMark, Digimarc, …) and fingerprint
  lookups are not removed — content is never re-encoded.
- Other PDF attachments (e.g. ZUGFeRD XML) are kept; the data-less `/C2PA`
  marked-content tag can remain in PDF content streams.
- Some MOV (variable frame rate) and AVIF files are currently rejected; fix
  pending.

Earlier releases: see [GitHub Releases](https://github.com/mastrchief05/FreshFile/releases).
