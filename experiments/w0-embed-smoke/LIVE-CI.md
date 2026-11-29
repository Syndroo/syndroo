# W0-1 live acceptance in GitHub Actions

`live.ts` is the line-B half of the W0-1 embed smoke, driven by real
credentials: it connects, reads back, previews, freezes a publish intent
and re-reads it — the same chain `smoke.ts` proves on a machine with
connections, but repeatable in CI. **It never executes a publish, so a
run posts nothing.** `.github/workflows/live-acceptance.yml` runs it and
is manual-only (`workflow_dispatch`); it is not wired to push or pull
requests.

## Secrets

Configure these on the **`live-acceptance` environment** so they are only
released to this workflow and can sit behind an approval:

1. Repository **Settings → Environments → New environment**, name it
   exactly `live-acceptance`.
2. On that environment: enable **Required reviewers** (yourself) under
   protection rules, and add the secrets below under **Environment
   secrets**.
3. (Repository-level secrets under Settings → Secrets and variables →
   Actions also reach the job, but environment secrets are the intended
   home: the approval gate only exists on the environment.)

| Secret | Used for | Notes |
| --- | --- | --- |
| `SYNDROO_LIVE_BLUESKY_HANDLE` | Bluesky identifier (handle or email) | |
| `SYNDROO_LIVE_BLUESKY_APP_PASSWORD` | Bluesky **app password** | Never the account password. Create one under Bluesky Settings → Privacy and security → App passwords. |
| `SYNDROO_LIVE_DEVTO_API_KEY` | DEV.to API key | From DEV.to Settings → Extensions → API Keys. |
| `SYNDROO_LIVE_MASTODON_INSTANCE` | Mastodon instance origin | Accepted by the workflow but **not verifiable** — see "Not verified" below. |
| `SYNDROO_LIVE_MASTODON_ACCESS_TOKEN` | Mastodon access token | Same as above. |

A provider whose secrets are incomplete is skipped with a line naming the
missing variables; with no complete group the run prints
`no live providers configured` and exits 0. Use dedicated test accounts
where you can: the credentials are real and connect performs real
authentication against the platforms.

## Triggering a run

Actions tab → **Live acceptance** → **Run workflow** → approve the
`live-acceptance` environment deployment when prompted. The job checks
out, builds, and runs the harness once; concurrency is guarded so two
runs cannot overlap.

The same harness runs locally with the same variables:

```bash
npm run build
SYNDROO_LIVE_BLUESKY_HANDLE=… SYNDROO_LIVE_BLUESKY_APP_PASSWORD=… \
  node experiments/w0-embed-smoke/live.ts
```

State is created in a fresh temporary directory per run and deleted
afterwards; the default state root is never touched (the harness asserts
the runtime's state root is inside the temporary directory and fails
closed otherwise). Every printed line passes through a redactor that
removes the exact secret values, and the approval token produced by
prepare is never printed.

## What a green run verifies (layer 1)

Per configured provider (Bluesky, DEV.to):

- **The platform accepts the credentials right now.** Connect is not a
  local formality: the Bluesky provider exchanges the identifier and app
  password for a session against `bsky.social` during connect
  (`packages/provider-bluesky/src/index.ts`, `requestSession`), and the
  DEV.to provider resolves the API key with `GET /api/users/me`
  (`packages/provider-devto/src/index.ts`, `requestIdentity`). A rejected
  credential fails the run.
- **The read surfaces see the connection** (`status` overview and
  connections list contain it).
- **Preview compiles** for the connection. Preview is offline by design:
  it verifies local payload freezing only. Its result states
  `unverified: ["credentials", "current_identity", "publish_permission"]`
  and the harness prints that as returned — preview alone proves nothing
  about the account.
- **Prepare re-verifies the stored credentials against the platform.**
  Core calls the provider's `connect.verify` for every target during
  prepare (`packages/core/src/publish/prepare.ts`) and fails if the
  identity no longer matches the connection binding — so a token revoked
  after connect fails here. Prepare only freezes the intent and stores an
  approval record; nothing is sent.
- **The frozen operation reads back** through `status`, proving the
  record is durable.

## What is not verified

- **Actual posting.** Execute is layer 2 and a separate, future decision;
  this harness has no code path to it.
- **Mastodon.** Its connect is OAuth-only: `runConnect`
  (`packages/provider-mastodon/src/index.ts`) starts an authorization
  redirect, and a credentials resume is refused by design ("rather than
  inventing a token import"). No public Core surface turns a raw access
  token into a connection, so the harness reports Mastodon as
  `unsupported` and never counts it as passed. Verifying Mastodon live
  needs the interactive OAuth flow (a human in a browser), e.g. the
  line-B smoke on a developer machine.
- **Failure granularity.** At the Core surface, a rejected credential
  and an unreachable platform both surface as `CONNECT_STEP_UNKNOWN` at
  connect time (and `PROVIDER_UNAVAILABLE` at prepare). The log tells you
  the provider failed, not which of those two it was.
- **The remote/server runtime.** This harness exercises the local
  library surface only, like `smoke.ts`.

## Layer 2 (not in this change)

A real test post (prepare → execute against a throwaway account, then
read back and delete) is a separate decision with its own review. Nothing
here pre-approves it.
