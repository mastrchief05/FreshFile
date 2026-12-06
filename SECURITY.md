# Security Policy

FreshFile is a privacy tool; reports about metadata that survives cleaning
are treated as security issues, not ordinary bugs.

## Reporting

Please **do not open a public issue** for security problems. Instead, use
GitHub's private vulnerability reporting on this repository
(Security tab → "Report a vulnerability"). You should receive a first
response within a few days.

Never attach private files to a report — reproduce with a synthetic sample,
e.g. `exiftool -Artist=test -GPSLatitude=48.1 sample.jpg`.

C2PA / Content Credentials that survive cleaning (a manifest that `c2patool`
still finds, or JUMBF/`caBX`/C2PA `uuid` data left in the output) are security
issues too. Out of scope, by design: invisible watermarks and soft bindings in
the pixels/samples (e.g. TrustMark, Digimarc) and fingerprint lookups — see
"C2PA / Content Credentials" in the README for the full list of limits.

## Scope

- The `freshfile` npm package (engine, CLI, browser entry)
- The published Docker image (`ghcr.io/mastrchief05/freshfile`)
- The Homebrew formula in `mastrchief05/homebrew-tap`

The freshfile.io website is a separate, private codebase; issues that only
affect the hosted service can be reported the same way.

## Supported versions

Only the latest released version receives fixes.
