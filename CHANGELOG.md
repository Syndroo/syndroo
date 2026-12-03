# Changelog

All notable Syndroo changes are recorded here. Releases use Semantic
Versioning and matching `v<version>` Git tags.

## [0.8.0](https://github.com/Syndroo/syndroo/compare/v0.7.2...v0.8.0) (2026-12-03)


### Features

* **cli:** collect X posts from the official data archive (fetch) ([#10](https://github.com/Syndroo/syndroo/issues/10)) ([c5b5ebd](https://github.com/Syndroo/syndroo/commit/c5b5ebd0ef2b0f3ba3634404565ae1d8e13c5cc9))
* **drafts:** W0-2 draft layer (@syndroo/drafts) ([#15](https://github.com/Syndroo/syndroo/issues/15)) ([6a79d03](https://github.com/Syndroo/syndroo/commit/6a79d03062aa46add6d07d4a205456e99d08fae9))
* **drafts:** W0-3 daemon with launchd scheduling ([#16](https://github.com/Syndroo/syndroo/issues/16)) ([bd7f358](https://github.com/Syndroo/syndroo/commit/bd7f35812a3b717a21e3dbc84472d5154aa9bf37))
* **provider-mastodon:** access-token credential connect ([#14](https://github.com/Syndroo/syndroo/issues/14)) ([bd58f48](https://github.com/Syndroo/syndroo/commit/bd58f480998ee36af8d3bfa06a7fb5141bec496b))
* **server:** Mastodon OAuth on the Cloudflare Worker and server connect mastodon ([#13](https://github.com/Syndroo/syndroo/issues/13)) ([e5b5630](https://github.com/Syndroo/syndroo/commit/e5b563086a474538b8de21b7daf9a582a8661c51))


### Bug Fixes

* **cli:** status --fetch help no longer promises fetch runs ([#11](https://github.com/Syndroo/syndroo/issues/11)) ([d4981be](https://github.com/Syndroo/syndroo/commit/d4981be3fe851a6088b0cca3f9e33040f76ae8de))
* **drafts:** normalize the daemon idempotency key's scheduled instant ([#17](https://github.com/Syndroo/syndroo/issues/17)) ([5b014e3](https://github.com/Syndroo/syndroo/commit/5b014e36ec981e8bdf2e435d91caa4be03dcd964))

## 0.7.2 — 2026-11-05

Stable maintenance release based on the published 0.7.0 train.

- Retains the complete self-hosted Server CLI and all 0.7.0 providers.
- Includes the post-0.7.0 Threads publish text fix and server onboarding/recovery guidance corrections.
- Advances all eleven workspace versions and internal package pins consistently to 0.7.2, including generated provider catalogs.
- Publishes matching provider, CLI, SDK, Server and Cloudflare Worker artifacts. No deployment is implied by this source release.

For upgrade, install the matching 0.7.2 package train. See `docs/releasing.md` for release checks; the 0.7.0 historical record below remains unchanged.

## 0.7.0

The architecture-v1 release train is published at `0.7.0`. It contains ten
public npm packages under `latest`, plus the private, bundled
`@syndroo/core` package.

### Added

- A local-first CLI with `connect`, `publish`, and `status`, explicit provider
  discovery, frozen confirmation, JSON envelopes, and a bundled Agent Skill.
- An optional `server` workflow that generates a user-owned Cloudflare project,
  verifies local and remote state, deploys an exact Worker artifact, configures
  Threads OAuth, and prepares manual GitHub CI without publishing content.
- Five official providers: Bluesky, Threads, LinkedIn, Mastodon, and DEV.to.
- A standalone HTTP SDK and self-hosted Node server.
- A Cloudflare Worker artifact with D1 state, Queues, Cron recovery, encrypted
  secrets, and fail-closed egress handling.
- Generated `THIRD_PARTY_LICENSES.txt` inventories inside the CLI, Server, and
  Worker bundles, derived from the packages actually compiled into each bundle.
- Reproducible local pack and seven-package global installation tooling for the
  full local CLI plus official provider set.

### Release manifest

The ten public packages are:

```text
@syndroo/provider-sdk@0.7.0
@syndroo/provider-bluesky@0.7.0
@syndroo/provider-threads@0.7.0
@syndroo/provider-linkedin@0.7.0
@syndroo/provider-mastodon@0.7.0
@syndroo/provider-devto@0.7.0
@syndroo/sdk@0.7.0
@syndroo/cli@0.7.0
@syndroo/server@0.7.0
@syndroo/cloudflare@0.7.0
```

`@syndroo/core@0.7.0` remains private and is compiled into the CLI, Server, and
Worker artifacts; it is not a runtime dependency of any published package.

### Verification boundaries

- Provider and server paths are fixture-tested. No live social account has been
  connected and no real post has been made.
- No Worker, Node server, GitHub environment, or Meta callback has been deployed
  from this release-preparation checkout.
- Local packed installation is not public-registry validation. Only a successful
  registry install verifies npm availability.

## 0.2.0-rc.1 (release candidate, not published)

Prepared candidate. The version lives in
`packages/cloudflare-worker/package.json`. Nothing in this section has been
published to npm, tagged, deployed, or accepted; publication is a separate
maintainer approval under [docs/releasing.md](docs/releasing.md).

### Changed

- Use the official `@atproto/api` SDK for Bluesky, retaining link facets,
  publication identifiers, bounded responses, and application-owned retries.
- Send Bluesky requests with `redirect: "manual"`. `workerd` rejects
  `redirect: "error"` before dispatching the request; `"manual"` keeps the same
  guarantee, because the response is inspected and a 3xx is a failure rather
  than a followed hop.
- Enable platforms independently from their credentials. Reject unconfigured
  platforms before persistence or enqueueing; default the Bluesky host to
  `bsky.social`.
- Require only `SYNDROO_API_KEY` during production setup. Configure platform
  secrets after deployment. Local development uses the `local` Wrangler
  environment to load optional platform credentials.
- Commit publication state transitions together with their Post aggregate
  update in one D1 transaction, including the claim read. A statement failure
  rolls the claim back; an unknown commit outcome stays on the conservative
  path instead of resetting a publication to `pending`.
- Rebuild the Worker bundle from source into a clean output directory before
  packaging, instead of reusing an existing `dist/`. The build removes the
  output directory first, strips the absolute build path from the source map,
  drops Wrangler's generated `README.md`, and `npm run verify:package` checks
  the packed artifact against the built bundle.
- Raise the toolchain floor to `wrangler@^4.132.0`, `@cloudflare/workers-types`
  `^5.20260915.1`, and `@cloudflare/vitest-plugin` `^1.1.10`, and refresh the
  lockfile after the audited dependency findings.

### Added

- Optional maintenance admission control: the non-secret variable
  `SYNDROO_MAINTENANCE` with the exact value `true` rejects authenticated
  `POST /v1/posts` with HTTP `503` before the request body, the
  `Idempotency-Key`, or D1 is read. `GET /health` and authenticated post queries
  keep working, and the switch does not pause Queue consumers or the Cron
  Trigger.

- Strict retry deadlines through migration
  `packages/cloudflare-worker/migrations/0003_retry_timing.sql`, which adds the
  nullable `publications.retry_at` column. Claim and Cron selection both require
  the deadline, so a duplicate Queue message cannot start the next attempt
  early. Minimum waits are 60 seconds after the first failure and 120 seconds
  after the second, the application attempt limit stays at three, and ambiguous
  outcomes are never retried automatically.

- A local Mock SNS end-to-end gate (`npm run test:e2e`, `npm run check:e2e`)
  that drives the bundled Worker, D1, Queue, Cron handler, and real adapters
  against loopback Mock SNS servers with fake credentials. See
  [docs/testing.md](docs/testing.md).

- Package verification (`npm run verify:package`) covering the packed artifact,
  and generated third-party license text for the bundled Worker.

- Native LinkedIn public text publishing with explicit author/API version,
  little-text escaping, header-based confirmation, and ambiguous-write protection.

- Native Tumblr NPF text publishing with OAuth 1.0a, optional blog credentials,
  preflight text validation, bounded responses, and ambiguous-write protection.

- X text publishing through the official `@xdevplatform/xdk` SDK, optional
  OAuth 1.0a credentials, official weighted text validation, and bounded
  application-controlled requests without SDK retries.

- Thin deployment architecture with the public
  `@syndroo/cloudflare-worker` package.
- Apache License 2.0, NOTICE, DCO contribution policy, CI, and npm release
  workflow.

### Migration and rollback

- Apply migration `0003_retry_timing.sql` before deploying this Worker version;
  `npm run deploy` applies pending migrations before the code deploy. The
  migration is compatible with the previously deployed Worker: rows written by
  older code keep `retry_at` as `NULL` and stay immediately eligible.
- Rolling back to older Worker code keeps publishing against the migrated
  database but cannot enforce the stored retry deadline, so a duplicate Queue
  message or a Cron scan can start the next attempt before the earliest stored
  retry time. Roll back code only if that trade-off is acceptable. Do not
  reverse the migration, and do not reset publication statuses by hand; a
  retryable failure returning a publication to `pending` with a `retry_at`
  deadline is the retry policy, not a rollback.

### Licensing

- `@xdevplatform/xdk@0.6.6` declares `"license": "MIT"` and an author in its
  `package.json`, but the published tarball for that exact version contains only
  `dist/`, `package.json`, and `README.md`, and the upstream repository has no
  `LICENSE` or `COPYING` file. The package attributes no license or copyright
  text. The distribution therefore adds the canonical SPDX MIT text, leaving the
  `<year> <copyright holders>` placeholder unmodified, and records the source
  URL and SHA-256 next to it as a supplement. This is not the upstream project's
  license file, it asserts no copyright holder, and it is not a statement that
  every legal obligation in this distribution has been reviewed or certified.

### Verification status

- Local unit and script suites pass. Gate totals are recorded by the release
  maintainer after the final run rather than carried in this changelog.
- Bluesky and Threads are exercised locally through the Mock SNS gate only.
  Live-account acceptance has not been performed. X, Tumblr, and LinkedIn are
  experimental and have not been validated live.
