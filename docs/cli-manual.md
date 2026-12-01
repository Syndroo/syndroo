# Syndroo CLI manual

This manual covers the architecture-v1 `syndroo` command. Its default path has
three local operations: `connect`, `publish`, and `status`. An optional `server`
command family initializes, deploys, and operates a user-owned Cloudflare
deployment with separate state and credentials
([remote-compatibility.md](remote-compatibility.md)).

Status: `0.7.0` is prepared, but npm availability must be verified before it is
announced. The CLI has **no live-account acceptance**. Provider and server paths
are covered by tests against controlled fixtures. Every command and flag on this
page is checked against the built `dist/bin.js`.

## Install and run

After publication, install the complete seven-package local CLI set with the
runtime and project context you intend to keep using:

```bash
cd /path/to/project
command -v node npm
node --version                 # must be >=24.19.0
npm root --global
npm prefix --global
npm install --global \
  @syndroo/cli@0.7.0 \
  @syndroo/provider-sdk@0.7.0 \
  @syndroo/provider-bluesky@0.7.0 \
  @syndroo/provider-threads@0.7.0 \
  @syndroo/provider-linkedin@0.7.0 \
  @syndroo/provider-mastodon@0.7.0 \
  @syndroo/provider-devto@0.7.0
command -v syndroo
syndroo --version
```

Use the same runtime for the install, `npm root --global`, `syndroo --version`,
the Skill lookup, and later commands. With mise that means wrapping each step,
for example `mise exec -- npm install --global ...` and
`mise exec -- syndroo --version`; `mise which node` and `mise which npm` show the real paths
behind its shims. Other managers work the same way with their own activation.
Manager shims are expected, so verify that `command -v syndroo` resolves to the
installation you just made rather than comparing pathnames. If it does not
resolve, activate the project runtime or run the install once with the manager you
intend to keep using; do not add a second global install under a different Node
and do not prepend a package-manager bin directory to `PATH`.

`@syndroo/cli` requires Node.js `>=24.19.0`. The bundle inlines private
`@syndroo/core` and `@syndroo/provider-sdk`, so it needs no unpublished package
at runtime. POSIX hosts are supported for local state writes.

Contributors can instead run `npm ci`, `npm run build`, and
`node packages/cli/dist/bin.js`.

## Command surface

Four local business commands, plus the optional server workflow, help and
version:

```text
connect [options] [provider]  Connect, update or disconnect a provider account.
publish [options]             Prepare, execute or retry a publication.
status [options]              Query providers, connections and operations.
fetch [options]               Collect posts from an official X data archive.
daemon [options] <command>    Operate the local Draft daemon.
server [options] <command>    Initialize or operate a Cloudflare deployment.
```

A bare `syndroo`, `syndroo --help`, `syndroo -h`, `syndroo --version` and
`syndroo <command> --help` need no configuration, credentials, state writes or
network calls.

### Server commands

Run server commands from the project or select it explicitly with
`server --project <directory>`. The project path defaults to the current
directory and is never inferred from a parent.

| Command | Effect |
| --- | --- |
| `server init [directory]` | Create the tracked configs, pinned package manifest and lockfile, sample post, and local Git initial commit. `--github OWNER/REPO` adds explicit remote creation and push; `--private` is the default and `--public` must be selected. |
| `server doctor` | Read-only local and authenticated checks. It does not repair, install, generate keys, create resources, or prove publication readiness. |
| `server deploy --yes` | Provision missing owned resources and deploy the packed Worker. `--account ID` selects or reconciles an account; `--recover PATH|-` imports nonsecret ownership evidence; `--credentials-stdin` imports missing generated credentials. |
| `server connect threads` | Run Threads OAuth against the confirmed deployment. Uses `--app-id ID`; App Secret comes from hidden input, `THREADS_APP_SECRET`, or `--app-secret-stdin`. |
| `server connect mastodon` | Run Mastodon OAuth against the confirmed deployment. Uses `--instance URL`; scopes default to `read:accounts,write:statuses` (override with `--scopes`). The app is registered with the instance dynamically unless `--client-id ID` is supplied with a client secret from hidden input, `MASTODON_CLIENT_SECRET`, or `--client-secret-stdin`. |
| `server ci setup github --repo OWNER/REPO --yes` | Install the manual workflow locally and configure the scoped `threads-ci` GitHub environment. It never uploads the Cloudflare admin or encryption keys. |
| `server publish threads` | Publish one `{ "text": string }` document with a scoped `SYNDROO_TOKEN`, explicit `--yes`, and a stable `--request-id`. |

`server init` is local unless `--github` is supplied. `server ci setup github`
does not commit, push, dispatch, or publish its generated workflow. Deployment
and publication are separate authorized actions. Browser Wrangler login
remains a human action; no token belongs in chat or argv.

With `--github`, the initial push occurs before deployment and Threads OAuth.
Deploy/connect later update the tracked `syndroo.config.jsonc`. Before manual CI
dispatch, review and explicitly commit/push that config, the generated workflow,
and intended tracked posts. Use existing authorization for that exact push when
it is already present. Keep `.syndroo/`, `node_modules/`,
`wrangler.effective.jsonc`, environment files, and private state out of Git.

The generated tracked files have separate owners:

- `syndroo.config.jsonc` owns application settings.
- `wrangler.jsonc` owns Cloudflare platform configuration.
- `wrangler.effective.jsonc` and `.syndroo/` are generated or private and
  ignored.
- Resource IDs, account IDs, deployment receipts, and secret values stay in the
  private server state, not in tracked configuration.

Deployment credentials and state live under
`${XDG_STATE_HOME:-$HOME/.local/state}/syndroo/serverctl-v1`. Directories and
files are permission restricted and bound to the project, account, and Worker;
they are not encrypted. Back up the directory through a protected channel. A
fresh clone cannot recreate `API_BEARER`, `SECRET_KEY`, or `RUNTIME_KEY`.

For supported credential import, pipe one strict JSON object containing all
three named values to `server deploy --yes --credentials-stdin`. The caller must
obtain that object securely and must not print it. Existing deployment keys are
never regenerated or rotated merely because the local store is missing. This
release has no automatic token refresh or key rotation.

After an interrupted deploy, preserve the reported operation ID, confirmed
resources, and private machine receipt. Do not hand-edit state or adopt same-name
resources without verified ownership. The failure envelope's `details.evidence`
is diagnostic:

| Field | Values | Meaning |
| --- | --- | --- |
| `stage` | `deploy`, `verification` | Which phase could not be confirmed |
| `processStatus` | `exited`, `timed_out`, `output_limit`, `spawn_error` | How the Wrangler subprocess ended |
| `processExitCode` | integer or `null` | Exit code when one exists |
| `receipt` | `complete`, `missing`, `unreadable`, `invalid`, `incomplete`, `mismatched_worker`, `target_mismatch` | What the machine receipt proves |
| `receiptRetained` | boolean | A receipt file was retained; never completeness or usability |

An unknown outcome is not a failed deployment, and a timeout is not a rejection.
Details are allowlisted: no raw stdout, stderr, path, or secret is rendered, in
JSON or in the human diagnostic. Follow `details.nextAction`:

| `nextAction` | Effect |
| --- | --- |
| `RETRY_DEPLOY` | Retry after checking the reported failure. With `stage: deploy` and `processStatus: spawn_error` the subprocess never started, so fix the local install first. |
| `RERUN_DEPLOY_TO_RECONCILE` | Rerun the same project. A complete receipt may reconcile without a new deploy; a missing or invalid one usually makes the rerun ask for explicit evidence. |
| `PROVIDE_DEPLOY_RECOVERY` | Supply verified evidence with `--recover`, as below. |

`--recover` accepts a nonsecret JSON file or `-` for stdin; the value is never
JSON on argv:

```bash
printf '%s\n' '{"workerTag":"VERIFIED_WORKER_TAG","versionId":"VERIFIED_VERSION_ID"}' \
  | syndroo server deploy --yes --recover -
```

Both identifiers must be obtained read-only from the verified account with the
project-local Wrangler, pinning `CLOUDFLARE_ACCOUNT_ID` for each command. The
Worker tag comes from the Cloudflare Workers service metadata
(`result.default_environment.script.tag`), not from `deployments list` or
`versions view`; the active version comes from the latest deployment. Verify its
bindings against the project's D1 database, queues, and recorded origin, and
check the public target through that Worker's own read-only Domains & Routes
metadata; `versions view` returns neither the target nor the Worker tag. The
minimal Worker-recovery shape is the two fields above, while `--recover` also
accepts `d1Id` and `queues` for resource recovery. The exact procedure, including
a token-safe Node snippet, is the canonical one in
[`packages/cli/skills/syndroo/references/server.md`](../packages/cli/skills/syndroo/references/server.md).
The Worker name or a `/health` response is never sufficient evidence.

Explicit recovery establishes the baseline only; the recorded account, project,
and Worker ownership are still verified, and the command then deploys a new
version under a fresh operation ID, which needs the same deployment
authorization as any other deploy.

Account selection is a separate failure from authentication. When `--account`,
`CLOUDFLARE_ACCOUNT_ID`, or a Wrangler `account_id` cannot be used,
`SERVER_DEPLOY_ACCOUNT_SELECTION_REQUIRED` asks for an accessible account:
run the project-local `./node_modules/.bin/wrangler whoami`, choose an ACCOUNT ID
(not a member or user ID), and pass it with `server deploy --account <ACCOUNT_ID>`.
Retry the login only if that check reports the session itself failed; a genuine
authorization refusal keeps its own authentication or permission code.

### Global flags

Extracted before the command, so they work anywhere on the line:

| Flag | Effect |
| --- | --- |
| `--config <absolute path>` | Select the configuration file. A relative path is refused. |
| `--json` | Write exactly one JSON envelope to stdout; diagnostics and any human preview go to stderr. |
| `--verbose` | Add diagnostics on stderr. `--json` output is unchanged. |
| `--no-color` | Disable ANSI styling. `NO_COLOR` and a non-TTY stdout do the same. |
| `--help`, `-h` | Print help and exit `0`. |
| `--version` | Print `<version> (node <version>)` and exit `0`. |

A repeated global flag is a usage error, not last-one-wins.

### `connect`

| Flag | Effect |
| --- | --- |
| `[provider]` | Provider id to connect, for example `bluesky`. |
| `--label <label>` | Set the connection label. |
| `--connection <connectionId>` | Reconnect or refresh an existing connection. |
| `--from-env` | Import credentials from `SYNDROO_CREDENTIALS`. |
| `--credential-file <path>` | Import credentials from a JSON file. |
| `--update <connectionId>` | Change a connection's label or default flag. |
| `--disconnect <connectionId>` | Disconnect a stored connection. |
| `--input <file>` | Read a whole machine `ConnectRequest`; `-` reads stdin. Cannot be combined with a provider positional. |
| `--redirect-uri <uri>` | OAuth redirect URI to register; defaults to a loopback URI. |
| `--callback-url <url>` | Redirected URL to verify; `-` reads it from standard input. |
| `--default` | Mark the connection as default. Only valid with `--update`. |
| `--no-default` | Clear the default flag. Only valid with `--update`. |

```bash
syndroo connect bluesky
syndroo connect bluesky --from-env
syndroo connect bluesky --credential-file ./bluesky.json
syndroo connect bluesky --label work
syndroo connect bluesky --connection conn_example
syndroo connect --input ./connect.json
syndroo connect --update conn_example --label personal
syndroo connect --update conn_example --default
syndroo connect --update conn_example --no-default
syndroo connect --disconnect conn_example
```

A provider positional starts a connection. On a terminal, a `credential_input`
step is prompted field by field and secret fields are read with echo disabled.
Without a terminal, or with `--json`, the CLI reports `action_required` and exits
`0`; it never blocks waiting for input. `--from-env` and `--credential-file` are
mutually exclusive, and neither is guessed when the provider needs credentials.

The four entry points are mutually exclusive: a provider positional,
`--input`, `--update` and `--disconnect`. `--label` and `--connection` belong to
the provider positional; `--label`, `--default` and `--no-default` belong to
`--update`. `--default` without `--update` is a usage error, so the default flag
is set with `connect --update <connectionId> --default`, not on the initial
connect.

A `resume` request carries credentials or a callback exchange and is therefore
only accepted from stdin (`--input -`), never from a named file.

### `publish`

| Flag | Effect |
| --- | --- |
| `--input <file>` | Read a request document; `-` reads stdin. |
| `--data <json>` | Inline request document. |
| `--retry <operationId>` | Retry an operation's eligible targets. |
| `--to <connectionId>` | Retry target connection; repeatable. Required with `--retry`. |
| `--request-id <id>` | Stable request identity for this logical call. |
| `--dry-run` | Offline preview; no state, credential or network access. |
| `--yes` | Auto-confirm the frozen intent this process just prepared. |

Exactly one source: `--input <file>`, `--data <json>`, or `--retry <operationId>`
with one or more `--to <connectionId>`. A conflict, a missing source, `--to`
without `--retry`, or `--dry-run` with `--retry` is a usage error.

```bash
syndroo publish --input post.json
syndroo publish --input post.json --dry-run
syndroo publish --data '{"type":"prepare","content":{"text":"Hello"},"targets":[{"provider":"bluesky"}]}'
syndroo publish --input - --json < execute.json
syndroo publish --retry op_example --to conn_example
```

In human mode a `prepare` result prints a summary of the frozen preview — at most
three render lines per target, measured against the real terminal width, with an
80-column fallback for appended logs — and then asks the controlling terminal
`Publish to N accounts? [y/N/v]`. `v`/`view` expands the complete frozen preview
and asks again; it does not reset the confirmation window. A `y`/`yes` answer
executes the same in-process token and prints the execution; `n`/`no`, an empty
line and end-of-input decline, printing the exact later command and exiting `5`;
any other answer is not an authorization and asks again within the same window. A
run where no terminal can show the preview and read the answer prepares, prints
the later command and exits `0` without sending. `--json` never prompts, and
`--yes` skips the prompt but not the frozen-intent checks.

`--yes` only auto-confirms the intent this process just prepared: it re-mints no
credential, bypasses no identity binding, expiry, provider validation, frozen
payload or idempotency rule, and creates no second `prepare`. `--dry-run --yes`
stays offline and sends nothing. On an explicit `execute` or a `retry` request it
adds nothing. A repeated request id replays the stored result instead of
preparing again.

An execute request carries a live approval token, so it is only ever read from
stdin. A `retry` request built from `--retry`/`--to` resolves each connection id
through `status --connections`; an unknown id is `NOT_FOUND` and a repeated id is
`DUPLICATE_TARGET`.

### `status`

| Flag | Effect |
| --- | --- |
| `--provider <providerId>` | Ask about one provider. |
| `--connections` | List stored connections. May be combined with `--provider`. |
| `--operation <operationId>` | Read one operation. |
| `--operations` | Page through operation summaries. |
| `--fetch` | Fetch ledger summary. |
| `--limit <count>` | Page size for `--operations`, 1 to 100. |
| `--cursor <cursor>` | Opaque cursor for `--operations`. |

```bash
syndroo status
syndroo status --provider bluesky
syndroo status --connections
syndroo status --provider bluesky --connections
syndroo status --operation op_example
syndroo status --operations --limit 20
syndroo status --operations --limit 20 --cursor <cursor>
syndroo status --fetch
```

At most one of `--connections`, `--operation`, `--operations` and `--fetch` may
be used. `--provider` cannot be combined with `--operation` or `--operations`.
`--limit` and `--cursor` belong only to `--operations`. With no selector, the
overview is returned. Nothing here creates the state root, takes a write lock,
reads a secret or calls a provider: reads never mutate and never repair.

### `fetch`

Local CLI only. Collects one account's posts from the official X data archive
into a grantdai-data repository, in two phases like `publish`. The transport
is the user-downloaded archive only: no network access, no scraping, no API.

Unverified: `@syndroo/provider-x` is fixture-tested; no real X archive has
been run yet. First real-archive acceptance is pending.

| Flag | Effect |
| --- | --- |
| `--archive <path>` | The X data archive: a `.zip` file (extracted once into the state root's scratch area; a dry run extracts to a temporary directory instead) or an extracted directory. |
| `--target <dir>` | The grantdai-data repository; must hold `tweets/zh` and `tweets/en`. |
| `--since <date>` | First JST date (`YYYY-MM-DD`); default is the beginning of time. |
| `--until <date>` | Last JST date, inclusive; default is today (JST). |
| `--editorial <file>` | Agent-supplied editorial JSON keyed by head post id (`slug`, `titleZh`, `titleEn`, `tags`, `enText`, optional `threadEn`, optional approved `zhText`). |
| `--execute` | Execute a prepared plan; the approval token arrives only as `{"approvalToken":"…"}` on standard input. |
| `--request-id <id>` | Stable request identity for this logical call. |
| `--dry-run` | Prepare only; writes no state and keeps no plan (a zip is extracted to a temporary directory that is removed afterwards). |
| `--yes` | Execute the plan this process just prepared, without bypassing any check. |

```bash
syndroo fetch --archive ~/Downloads/twitter-2026-11-28.zip \
  --target ~/grantdai-data --editorial ./editorial.json \
  --since 2026-11-12 --until 2026-11-26 --json
printf '%s' '{"approvalToken":"TOKEN_FROM_PREPARE"}' | syndroo fetch --execute --json
syndroo status --fetch --json
```

Prepare freezes a plan and a draft workspace under the state root
(`<stateRoot>/fetch/`): the Chinese drafts are final, the English drafts hold
the editorial translations (or a placeholder the execute phase refuses), and
video posters are supplied into the drafts by the agent. Execute re-verifies
the frozen plan — Chinese draft hashes, no placeholder, the plan's content
checks re-run over the final draft contents, posters and media present,
ledger and repository unmoved — before writing anything, and records
the import in the ledger, so a rerun of the same window imports nothing twice.

### `daemon`

Local CLI only. Operates the daemon that fires scheduled
[Drafts](drafts.md): the full contract is in [daemon.md](daemon.md). The
daemon scans one draft folder every 60 seconds; a Draft due within the
120-second grace window is digest-checked and published in-process
(prepare, then execute of the intent that prepare just froze — the
`publish --yes` model), a Draft edited after scheduling is marked
`changed` unsent, and a Draft older than the grace window is marked
`missed` and never sent unattended.

Unverified: the daemon is fixture-tested (unit tests plus one full scan
against the fake provider). The launchd live acceptance on a Mac has not
been run yet.

| Command | Effect |
| --- | --- |
| `daemon run --drafts <dir>` | Run the daemon in the foreground until signalled. Refuses to start when a live daemon already holds the folder's lock. |
| `daemon install --drafts <dir>` | Write `~/Library/LaunchAgents/com.syndroo.daemon.plist` with the absolute Node and CLI paths resolved at install time, and load it on macOS. |
| `daemon uninstall` | Unload (macOS) and remove the launchd agent; a no-op report when not installed. |
| `daemon status --drafts <dir>` | Report running state, pid, last scan, pending and missed counts from the daemon's own state file. |

```bash
syndroo daemon run --drafts ~/drafts
syndroo daemon status --drafts ~/drafts --json
syndroo daemon install --drafts ~/drafts
syndroo daemon uninstall
```

## Configuration

```json
{
  "version": 1,
  "stateRoot": "/absolute/path/to/state",
  "providers": { "bluesky": { "path": "./plugins/bluesky" } }
}
```

| Key | Meaning |
| --- | --- |
| `version` | Must be `1`. Any other value is refused and never migrated. |
| `stateRoot` | Optional. An absolute path, or a path resolved against the config file's directory. Defaults to `$XDG_STATE_HOME/syndroo/runtime-v1`. |
| `providers` | Optional. Provider id to `{ "path": "<local package root>" }`, at most 100 entries. An override replaces the built-in catalog entry and its provenance. |

The default config file is `$XDG_CONFIG_HOME/syndroo/config.json`, falling back
to `$HOME/.config/syndroo/config.json`. `--config` is the only way to select
another one, and it must be an absolute path that exists. The file is at most
64 KiB, must be strict JSON, rejects unknown top-level keys, and rejects any key
that looks like a token, secret, password, API key or credential rather than
ignoring it. State root and provider paths resolve against the config file's
directory, so changing the working directory cannot change which plugin or which
state a run uses.

## State

State lives under the resolved state root. Directories are created `0700` and
files `0600`. Those permissions limit access; they are not encryption. The state
holds connection records, operation intent, deliveries and a request journal, and
it contains post text and account identity in plain files.

`status` never repairs state. A lock whose owner record is missing is fail-closed:
the CLI will not delete or reclaim it on its own. Diagnose that condition by hand
with every Syndroo process stopped, and keep the files as evidence.

## Credentials

Credentials are imported once and then managed by Core. Later calls read the
Core credential store, never the original environment variable or file.

`--from-env` reads exactly one variable, `SYNDROO_CREDENTIALS`, whose value is a
strict-JSON object of the provider's credential fields. `--credential-file <path>`
reads the same object from a plain JSON file.

| Provider | Credential fields | Notes |
| --- | --- | --- |
| `bluesky` | `identifier`, `password` | `password` is an app password, not the account password. The positional `connect bluesky` form works. |
| `devto` | `apiKey` | Sent as the `api-key` header; identity is `GET /api/users/me`. The positional `connect devto` form works. |
| `linkedin` | `client_id`, `client_secret` | Authorization-code flow; needs a `start` request with `redirectUri`. PKCE is deliberately absent. |
| `threads` | `client_id`, `client_secret` | Authorization-code flow; needs a `start` request with `redirectUri`. `threads_basic` and `threads_content_publish` are requested. |
| `mastodon` | `instance`, `accessToken` | Authorization-code flow with PKCE (S256), or import of an access token the instance issued on its Development settings page; needs a `start` request with `instance`, `redirectUri` and `scopes`. |

These five credential shapes are the ones the official provider manifests
declare, and each was checked against the built provider's `credentialInput`
schema. Only `bluesky` and `devto` can be started from the positional
`connect <provider>` form; `linkedin`, `threads` and `mastodon` require connect
options, so they are started with a whole `ConnectRequest` through
`connect --input -`. For `mastodon`, `--from-env` or `--credential-file` may
accompany that `--input` start: the session then completes by importing the
access token instead of awaiting the browser callback (see the Mastodon
section below). Next to any other `--input` document, a credential source is
a usage error.

```json
{ "identifier": "you.bsky.social", "password": "APP_PASSWORD" }
```

Never paste a secret into a shell argument, a document, a chat or a screenshot.
`--credential-file` reads a file you manage; `--from-env` reads one environment
variable. The CLI never reads `.env`, never mixes sources and never falls back to
another source.

## Getting credentials per platform

Each official platform is prepared differently. These steps come from the
recorded API evidence this tree was written against
(`outputs/provider-api-evidence.md`, kept outside this repository); where that
evidence recorded an unresolved point, this guide repeats the gap instead of
inventing a path.

### Bluesky (`bluesky`)

Registering nothing is needed: Bluesky posting uses an **app password**.

1. Open your Bluesky account settings and find the app-password screen. The two
   official pages the evidence checked give different navigation paths, so this
   guide does not assert one — look for "App Passwords".
2. Create a new app password and copy the value it shows once.
3. Connect with `identifier` (your handle or email) and `password` (that app
   password, not your account password):

   ```bash
   SYNDROO_CREDENTIALS='{"identifier":"you.bsky.social","password":"APP_PASSWORD"}' \
     syndroo connect bluesky --from-env
   ```

The CLI exchanges those two fields for a session at
`https://bsky.social/xrpc/com.atproto.server.createSession` by JSON body, not
HTTP basic auth, and stores the session token. To revoke, delete the app password
in the same settings area.

### DEV.to (`devto`)

1. Sign in and open your DEV.to account settings; the settings page issues a
   personal **API key**.
2. Store it as `apiKey`. The provider sends it in the `api-key` header and checks
   identity with `GET https://dev.to/api/users/me`.

```bash
SYNDROO_CREDENTIALS='{"apiKey":"DEVTO_API_KEY"}' \
  syndroo connect devto --from-env
```

The evidence did not confirm a primary key-regeneration or revoke procedure.
Rotate the key from the same settings page as a platform operation; the CLI
itself has no revoke command (unverified).

### LinkedIn (`linkedin`)

LinkedIn is a three-legged authorization-code flow that needs an app you
register yourself, and it needs a redirect URI before it can start.

1. Create a LinkedIn developer app and note its **client id** and **client
   secret**.
2. Request the scopes the flow asks for by default: `w_member_social` (post as
   the member) plus the OIDC scopes `openid` and `profile`.
3. Start the connect with a `start` request that carries `redirectUri`. The
   positional form `connect linkedin` fails, because `redirectUri` is required
   and only a whole `ConnectRequest` can set it:

   ```bash
   echo '{"type":"start","provider":"linkedin","options":{"redirectUri":"https://127.0.0.1:8080/callback"}}' \
     | syndroo connect --input - --json
   ```

   The result is `action_required` with a `credential_input` action asking for
   `client_id` and `client_secret`.
4. Resume that session with the pair; the result is `action_required` with an
   `open_url` action holding the authorization URL:

   ```bash
   echo '{"type":"resume","connectSessionId":"cs_example","stepRevision":1,
          "input":{"type":"credentials","credentials":{"client_id":"CLIENT_ID","client_secret":"CLIENT_SECRET"}}}' \
     | syndroo connect --input - --json
   ```

   The URL is built on `https://www.linkedin.com/oauth/v2/authorization` with
   `scope="w_member_social openid profile"`; the code is exchanged at
   `https://www.linkedin.com/oauth/v2/accessToken`. No PKCE parameter is sent:
   the evidence found none documented on LinkedIn's token endpoint.

Connect options: `redirectUri` (required), `scopes`, `clientId`, `clientSecret`.

The evidence retrieved no primary permission-removal or token-revoke procedure;
this guide does not assert a revoke URL.

### Threads (`threads`)

Threads is a Meta authorization-code flow and also needs an app you register.

1. Create a Meta app with the Threads use case and note its **client id** and
   **client secret**.
2. The flow requests `threads_basic` (required for token exchange and refresh)
   and `threads_content_publish`.
3. Start the connect with a `start` request carrying `redirectUri` (again the
   positional form fails without it):

   ```bash
   echo '{"type":"start","provider":"threads","options":{"redirectUri":"https://127.0.0.1:8080/callback"}}' \
     | syndroo connect --input - --json
   ```

   The result is `action_required` with a `credential_input` action for
   `client_id` and `client_secret`; resuming with the pair returns an `open_url`
   action built on `https://www.threads.net/oauth/authorize`. The provider then
   exchanges the code at `https://graph.threads.net/oauth/access_token` and
   trades the short-lived token for a long-lived one. The short-lived token
   lifetime is unresolved in the evidence, so no expiry is documented here.

Connect options: `redirectUri` (required), `scopes`, `apiHost`,
`authorizationHost`, `clientId`, `clientSecret`.

The evidence retrieved no revoke procedure for Threads.

### Mastodon (`mastodon`)

Mastodon is per-instance. The instance host is a connect option, not a plugin
constant, and it must be an `https://` URL.

1. Note your instance host, for example `https://mastodon.social`.
2. Start the connect with `instance`, `scopes` and `redirectUri`:

   ```bash
   echo '{"type":"start","provider":"mastodon","options":{"instance":"https://mastodon.social","scopes":["read:accounts","write:statuses"],"redirectUri":"http://127.0.0.1:8080/callback"}}' \
     | syndroo connect --input - --json
   ```

   Without `clientId`/`clientSecret` in the options the provider first registers
   an app with the instance (`POST /api/v1/apps`), which is a network call;
   supplying a pre-registered pair skips it. With the pair supplied the result
   is `action_required` with an `open_url` action on
   `https://<instance>/oauth/authorize`; the pre-registered path is the one
   exercised here, while the auto-registration path needs network access and was
   not completed in this tree.
3. PKCE with `S256` is used — Mastodon is the only provider here where PKCE
   support was verified. The token exchange is
   `POST https://<instance>/oauth/token`.

**Token import instead of the browser step.** An instance issues an access
token directly: *Preferences → Development → New application* shows **Your
access token** next to the client credentials — grant it the scopes the
connect asks for. Pair that token with the same `start` request and the
session completes without a browser:

```bash
echo '{"type":"start","provider":"mastodon","options":{"instance":"https://mastodon.social","scopes":["read:accounts","write:statuses"],"redirectUri":"http://127.0.0.1:8765/oauth/callback/mastodon"}}' \
  | SYNDROO_CREDENTIALS='{"instance":"https://mastodon.social","accessToken":"TOKEN"}' syndroo connect --input - --from-env --json
```

The start step still runs first, including the app registration above; the
authorization URL it returns is not used on this path. The provider verifies
the token with `GET /api/v1/accounts/verify_credentials` before Core stores
anything, and the stored bundle is the same `{ instance, accessToken }` the
OAuth flow produces. A rejected token fails the connect and stores nothing.
The positional `connect mastodon` form still cannot start a connection; the
import exists only alongside `--input`.

Connect options: `instance`, `redirectUri`, `scopes` (all required), and
optional `clientId`, `clientSecret`.

Mastodon's `POST /oauth/revoke` is documented by the platform, but the CLI ships
no revoke command; revoke from the instance or by the platform's own procedure.

### Completing an OAuth callback from the local CLI

LinkedIn, Threads and Mastodon reach an `open_url` / `wait_for_callback` step.
The local CLI completes that step itself, in one of two ways.

With a loopback redirect — the default, or the URI `--redirect-uri` names — the
CLI binds exactly that host, port and path for one delivery and consumes the
redirect in place. This needs a controlling terminal; without one the command
prints the authorize URL, reports `action_required` and exits `0` instead of
blocking.

With a redirect registered elsewhere, open the printed authorize URL and hand
back the URL the browser landed on: `connect <provider> --callback-url -` reads
one line from standard input, either piped or pasted at the terminal. A
delivered callback carries an authorization code, so the design forbids it on
the argument vector: an argv value that carries `code` or `state` is refused
with `CALLBACK_URL_INVALID` and exit `2` rather than used, and the session stays
open for the stdin form.

The redirected URL is never echoed, and neither the authorization code nor the
token reaches stdout, the envelope or a log. The self-hosted server keeps its own
`GET /oauth/callback/:provider` route
([remote-compatibility.md](remote-compatibility.md)) for a deployment that owns
the session. Bluesky and DEV.to do not need a callback.

## Request envelopes

Machine callers send strict JSON. The wire schema is
`packages/core/src/protocol/protocol.schema.json`; the three families are
`ConnectRequest`, `PublishRequest` and `StatusRequest`.

### Connect

```json
{ "type": "start", "provider": "bluesky", "label": "work" }
```

```json
{
  "type": "resume",
  "connectSessionId": "cs_example",
  "stepRevision": 1,
  "input": { "type": "credentials", "credentials": { "identifier": "you.bsky.social", "password": "APP_PASSWORD" } }
}
```

`resume` `input` is either `{ "type": "credentials", "credentials": { ... } }`
or `{ "type": "callback_complete" }` for an OAuth callback step.

```json
{ "type": "update", "connectionId": "conn_example", "changes": { "label": "personal", "isDefault": true } }
```

```json
{ "type": "disconnect", "connectionId": "conn_example" }
```

### Publish

Prepare one frozen snapshot:

```json
{
  "type": "prepare",
  "content": { "text": "Syndroo now publishes from the command line." },
  "targets": [{ "provider": "bluesky" }]
}
```

A target may name a stored connection and carry its own content and options:

```json
{
  "type": "prepare",
  "content": { "text": "Hello" },
  "targets": [
    { "provider": "bluesky", "connection": "conn_example" },
    { "provider": "mastodon", "options": { "visibility": "public" } }
  ]
}
```

Execute the token a prepare returned:

```json
{ "type": "execute", "approvalToken": "at_example" }
```

Retry explicit targets of an existing operation:

```json
{ "type": "retry", "retryOf": "op_example", "targets": [{ "provider": "bluesky", "connection": "conn_example" }] }
```

A document with no `type` is an ordinary `content` + `targets` document; the CLI
adapts it by adding `"type": "prepare"` before the request reaches Core. The wire
`PublishRequest` itself always carries a `type`. Choose exactly one source
(`--input`, `--data`, or `--input -`); the request is at most 64 KiB and is
strict JSON: comments, trailing commas, repeated keys, invalid UTF-8 and unpaired
surrogates are refused.

### Status

```json
{ "type": "overview" }
{ "type": "provider", "provider": "bluesky" }
{ "type": "connections", "provider": "bluesky" }
{ "type": "operation", "operationId": "op_example" }
{ "type": "operations", "limit": 20, "cursor": "…" }
```

`limit` must be an integer from 1 to 100 inclusive. `cursor` is at most 1024
characters. `status` supports exactly these five queries and no query language.

## Target options per provider

`options` on a target is validated against the provider's `publishOptions`
schema. `options` is rejected if the provider declares no options.

| Provider | `publishOptions` |
| --- | --- |
| `bluesky` | none (text only) |
| `threads` | `{ "text": string }` |
| `linkedin` | `{ "commentary": string, "visibility": string, "author"?, "distribution"?, "linkedinVersion"? }` |
| `mastodon` | `{ "visibility": string }` |
| `devto` | `{ "title": string, "body_markdown": string, "published"?, "tags"?, "canonical_url"?, "description"? }` |

`threads`/`linkedin`/`mastodon`/`devto` also accept shared `content.text` where
their `content` schema declares it; `devto` declares `text` optional and its body
comes from `body_markdown`.

## JSON output

With `--json`, stdout carries exactly one envelope and nothing else:

```json
{
  "protocolVersion": 1,
  "operation": "status",
  "ok": true,
  "result": { "type": "connections", "connections": [] },
  "error": null
}
```

On failure `ok` is `false`, `result` is `null`, and `error` is
`{ "code": string, "message": string, "details"?: { "field"?, "operationId"?, "retryAt"? } }`.
The message is a static, safe string; no raw error, stack, path or argv value is
ever placed in it.

Result shapes are declared by `StatusResult` and by the publish union:

- prepare → `{ "status": "confirmation_required", "operationId", "approvalToken", "expiresAt", "preview": [...] }`
- execute → `{ "phase": "execution", "operationId", "status", "deliveries": [...], "durabilityWarning"? }`
- `status` → one of `overview`, `provider`, `connections`, `operation`, `operations`.

`--json --verbose` still prints exactly one stdout envelope; the extra
identifiers and any reviewed safe diagnostics go to stderr, and no approval token
or second prepared envelope is added. `--json` output is a protocol extension:
the optional `presentation` fields on connections and previews and the optional
`diagnostic` field (type `SafeDiagnostic`) on failures are new, so a strictly
validating older client may reject them (see
[remote-compatibility.md](remote-compatibility.md)).

Results and previews can now carry optional display metadata:

- an account presentation `{ "accountName"?, "profileUrl"? }` on a connection
  view and on each preview target, and a target presentation that also allows a
  `label`;
- a frozen provider preview `{ "content", "fields" }` per target, so a reader
  sees the payload that was actually frozen rather than re-deriving it;
- an optional `diagnostic` (`SafeDiagnostic`) `{ "providerCode"?, "httpStatus"?,
  "message"? }` on a failed or unknown delivery, limited to verified codes and
  reviewed text.

`--dry-run` is a CLI-only preview and is **not** part of the wire schema. It
returns `{ "status": "preview", "preview": [...], "unverified": [...] }` inside
the publish envelope. `unverified` lists what the offline preview could not
confirm; treat it as unknown, not as success. The dry-run result requires an
existing connection for each target and fails with `NOT_FOUND` when a target has
none.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The call was handled: a query read, a prepare/execute returned, or a run fully succeeded. A prepare that returns `confirmation_required` is `0`; it did not publish anything. |
| `1` | Local failure: internal error, or a trusted result or state write that could not be persisted (`DURABILITY_ERROR`, `STATE_RECOVERY_REQUIRED`). |
| `2` | Usage, configuration, input, authentication or preflight rejection. Nothing was sent. |
| `4` | An execution round returned `unknown`: a write may have reached the provider. |
| `5` | A human explicitly declined at the confirmation step. Nothing was sent. |
| `6` | The execution finished and is known not to be fully successful (`failed` or `partial`). |
| `130` | The local process stopped on a signal. Server-side or provider work is not cancelled. |

Exit codes are part of the contract: an agent must read `result.status` as well
as the code, because `0` never means a platform published anything.

## Transport and egress

Every provider manifest declares its egress. The CLI resolves one transport per
provider and fails closed for an origin that was not declared. Mastodon is
`federated: true` with no fixed origins: its requests target the instance host
supplied at connect time. A cross-origin redirect is refused; only a same-origin
`https` redirect is followed.

## Retired local syntax

The local path has no top-level `doctor`, `posts`, `skill`, `auth`, `init`,
`receipts`, `retry`, `state` or `local *` commands, and no `--no-input` flag.
Commands under `server` are a separate workflow. This paragraph is a historical
note only.
`--yes` was retired with that older surface and is back in v1 with the narrow
auto-confirm meaning documented under `publish` above.

## Evidence and limits

- Commands and flags in this manual were verified against the built
  `syndroo`, including each per-command `--help`.
- JSON examples on this page were validated against the Core-generated
  validators for `ConnectRequest`, `PublishRequest` and `StatusRequest`.
- No live end-to-end call to any platform has been made. `dry-run` output,
  provider payloads and write outcomes are fixture-tested only.
- LinkedIn pins `LINKEDIN_VERSION` and is awaiting re-verification; Threads uses
  a single `auto_publish_text=true` call; see [releasing.md](releasing.md) and
  [testing.md](testing.md).
