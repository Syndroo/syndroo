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
| `SYNDROO_LIVE_MASTODON_INSTANCE` | Mastodon instance origin | The full `https://` origin of the instance, e.g. `https://mastodon.social` — the provider normalizes and binds the connection to it. |
| `SYNDROO_LIVE_MASTODON_ACCESS_TOKEN` | Mastodon access token | Issued by the instance itself: Preferences → Development → New application shows **Your access token** (grant it `read:accounts` and `write:statuses`). Verified remotely at connect; never the OAuth client secret. |
| `SYNDROO_LIVE_SERVER_ORIGIN` | Origin of your deployed Syndroo Worker | Feeds the Mastodon server probe — see "Mastodon (server probe)" below. All three server-probe secrets must be set together. |
| `SYNDROO_LIVE_SERVER_BEARER` | Deployment admin bearer (`API_BEARER`) of that Worker | Server probe only. This is the deployment credential from your server project, not a platform token. |
| `SYNDROO_LIVE_MASTODON_CONNECTION` | Mastodon connection id on that Worker | Created beforehand with `syndroo server connect mastodon` against the same deployment. |

A provider whose secrets are incomplete is skipped with a line naming the
missing variables; with no complete group and no complete server probe
the run prints `no live providers configured` and exits 0. Use dedicated
test accounts where you can: the credentials are real and connect
performs real authentication against the platforms.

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

Per configured provider (Bluesky, DEV.to, Mastodon):

- **The platform accepts the credentials right now.** Connect is not a
  local formality: the Bluesky provider exchanges the identifier and app
  password for a session against `bsky.social` during connect
  (`packages/provider-bluesky/src/index.ts`, `requestSession`), and the
  DEV.to provider resolves the API key with `GET /api/users/me`
  (`packages/provider-devto/src/index.ts`, `requestIdentity`). Mastodon
  connects through its token-import entrance: the start declares the
  instance, and the resume's access token is verified with
  `GET /api/v1/accounts/verify_credentials` before anything is stored
  (`packages/provider-mastodon/src/index.ts`, `verifyToken`). A rejected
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

## Mastodon (server probe)

The local layer above verifies a **locally created** Mastodon connection
(token import from CI secrets). This probe verifies a different
connection — the one stored on your deployed Worker, created through
OAuth — so the two paths complement each other and neither substitutes
for the other:

1. Deploy your own Worker (the `server` command family) and create the
   connection there with
   `syndroo server connect mastodon --instance <url>`. The Worker
   completes the OAuth flow; the provider registers an app with the
   instance dynamically, so there is no deployment-level app secret.
2. Store the three server-probe secrets above on the same
   `live-acceptance` environment.
3. Each run sends one publish **prepare** (never execute) for that
   connection through `@syndroo/sdk` — the same public client the CLI
   server commands use. Prepare re-verifies the stored credential
   against the instance, so a `confirmation_required` response proves
   the connection is live right now. A missing secret of the three
   prints a `skipped` line naming it; a failed probe fails the run.

This path is built and fixture-tested, but its first run against a real
deployment is still pending — no Worker has been deployed from this
tree yet, and no real Mastodon authorization has been completed through
it.

## What is not verified

- **Actual posting.** Execute is layer 2 and a separate, future decision;
  this harness has no code path to it.
- **A real Mastodon token run.** The local layer's Mastodon group runs
  on the provider's token-import entrance (`feat/mastodon-token-connect`);
  until that change is merged, the group fails cleanly at connect
  instead of passing. With it merged, the flow is fixture-tested end to
  end, but no real instance token has been through CI yet — the first
  green run is still pending, as is the server probe's first
  real-deployment run above.
- **Failure granularity.** At the Core surface, a rejected credential
  and an unreachable platform both surface as `CONNECT_STEP_UNKNOWN` at
  connect time (and `PROVIDER_UNAVAILABLE` at prepare). The log tells you
  the provider failed, not which of those two it was.
- **The remote/server runtime beyond the probe.** The local layer
  exercises the local library surface only, like `smoke.ts`; the
  Mastodon server probe reaches the deployed Worker for one prepare,
  but server-side connect, publish execution and status are not
  exercised by this harness.

## Layer 2 (not in this change)

A real test post (prepare → execute against a throwaway account, then
read back and delete) is a separate decision with its own review. Nothing
here pre-approves it.
