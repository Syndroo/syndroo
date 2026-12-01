# Local Syndroo CLI reference (protocol v1)

The local path has three commands: `connect`, `publish`, `status`. The separate
user-owned deployment path is documented in [server.md](server.md). This file is
the exact local surface; the audit for each command and flag is the built
`--help`.

## Global flags

| Flag | Effect |
| --- | --- |
| `--config <absolute path>` | Select the configuration file. A relative path is refused. |
| `--json` | Exactly one JSON envelope on stdout; diagnostics on stderr. |
| `--verbose` | Extra diagnostics on stderr; `--json` output is unchanged. |
| `--no-color` | Disable ANSI styling (`NO_COLOR` and non-TTY do the same). |
| `--help`, `-h` | Print help and exit `0`. |
| `--version` | Print `<version> (node <version>)` and exit `0`. |

A repeated global flag is a usage error. Bare `syndroo`, `--help` and `--version`
read no config, credentials, state or network.

## Paths

| What | Where |
| --- | --- |
| Config | `${XDG_CONFIG_HOME:-$HOME/.config}/syndroo/config.json`, or an absolute `--config` path |
| State | `${XDG_STATE_HOME:-$HOME/.local/state}/syndroo/runtime-v1`, or the config's `stateRoot` |

State directories are `0700`, files `0600`; that is access control, not
encryption, and the state holds post text and account identity.

## `connect`

```text
syndroo connect [options] [provider]
```

| Option | Effect |
| --- | --- |
| `--label <label>` | Set the connection label. |
| `--connection <connectionId>` | Reconnect or refresh an existing connection. |
| `--from-env` | Import credentials from `SYNDROO_CREDENTIALS`. |
| `--credential-file <path>` | Import credentials from a JSON file. |
| `--update <connectionId>` | Change label or default flag. |
| `--disconnect <connectionId>` | Disconnect a stored connection. |
| `--input <file>` | Whole machine `ConnectRequest`; `-` reads stdin. Not with a provider positional. |
| `--default` / `--no-default` | Set or clear the default flag. Only with `--update`. |

```bash
syndroo connect bluesky
syndroo connect bluesky --from-env
syndroo connect bluesky --credential-file ./bluesky.json
syndroo connect bluesky --label work
syndroo connect bluesky --connection conn_example
syndroo connect --input ./connect.json
syndroo connect --update conn_example --label personal
syndroo connect --update conn_example --default
syndroo connect --disconnect conn_example
```

The four entry points — a provider positional, `--input`, `--update`,
`--disconnect` — are mutually exclusive. `--default` without `--update` is a
usage error: the default flag is set with
`syndroo connect --update <connectionId> --default`.

`--from-env` and `--credential-file` are mutually exclusive. A `resume` request
is only accepted from stdin. Either source may accompany an `--input` start
for a provider whose session completes by credential import (Mastodon's
access token); next to any other `--input` document it is a usage error. On a
terminal a credential step is prompted field by
field; secret fields are read with echo disabled. Without a terminal, or with
`--json`, the command returns `action_required` and exits `0`.

### Connect requests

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
```json
{ "type": "update", "connectionId": "conn_example", "changes": { "label": "personal", "isDefault": true } }
```
```json
{ "type": "disconnect", "connectionId": "conn_example" }
```

`resume` `input` is either `{ "type": "credentials", "credentials": <object> }`
or `{ "type": "callback_complete" }`.

## `publish`

```text
syndroo publish [options]
```

| Option | Effect |
| --- | --- |
| `--input <file>` | Read a request document; `-` reads stdin. |
| `--data <json>` | Inline request document. |
| `--retry <operationId>` | Retry an operation's eligible targets. |
| `--to <connectionId>` | Retry target; repeatable and required with `--retry`. |
| `--request-id <id>` | Stable request identity for this logical call. |
| `--dry-run` | Offline preview; no state, credential or network access. |
| `--yes` | Auto-confirm the frozen intent this process just prepared. |

Exactly one of `--input`, `--data`, or `--retry`. A document without a `type` is a
`content` + `targets` document and becomes a `prepare`: the wire `PublishRequest`
always requires a `type`, and the CLI adds `"type": "prepare"` before the
document reaches Core. An `execute` request is read only from stdin.

```bash
syndroo publish --input post.json
syndroo publish --input post.json --dry-run
syndroo publish --data '{"type":"prepare","content":{"text":"Hello"},"targets":[{"provider":"bluesky"}]}'
syndroo publish --input - --json < execute.json
syndroo publish --retry op_example --to conn_example
syndroo publish --input post.json --yes
syndroo publish --input post.json --yes --json
```

On a terminal a `prepare` prints a summary of the frozen preview (at most three
render lines per target, measured against the terminal width) and asks
`Publish to N accounts? [y/N/v]`. `v`/`view` expands the full frozen preview and
asks again; the confirmation window is fixed at prepare time and `v` does not
extend it. `y`/`yes` executes the same in-process token; `n`/`no`, an empty line
and end-of-input cancel, printing the later command and exiting `5`; any other
answer is not an authorization and asks again within the same fixed deadline. With no terminal that can show the preview and read
the answer, the command prepares, prints the later command and exits `0`.

`--yes` auto-confirms the intent this process just prepared, so one call can
prepare and execute. It mints no credential and bypasses no identity binding,
expiry, provider validation, frozen payload or idempotency rule, and it creates
no second `prepare`. `--dry-run --yes` is still offline and sends nothing; on an
explicit `execute` or a `retry` request it adds nothing.

### Publish requests

```json
{ "type": "prepare", "content": { "text": "…" }, "targets": [{ "provider": "bluesky" }] }
```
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
```json
{ "type": "execute", "approvalToken": "at_example" }
```
```json
{ "type": "retry", "retryOf": "op_example", "targets": [{ "provider": "bluesky", "connection": "conn_example" }] }
```

A target is `{ provider, connection?, content?, options? }`. `options` is
validated against the provider's `publishOptions` schema; a provider that
declares no options rejects any.

## `status`

```text
syndroo status [options]
```

| Option | Effect |
| --- | --- |
| `--provider <providerId>` | Ask about one provider. |
| `--connections` | List stored connections (combines with `--provider`). |
| `--operation <operationId>` | Read one operation. |
| `--operations` | Page through operation summaries. |
| `--fetch` | Fetch ledger summary (CLI-local store, not a Core request). |
| `--limit <count>` | Page size, 1 to 100. |
| `--cursor <cursor>` | Opaque cursor. |

```json
{ "type": "overview" }
{ "type": "provider", "provider": "bluesky" }
{ "type": "connections", "provider": "bluesky" }
{ "type": "operation", "operationId": "op_example" }
{ "type": "operations", "limit": 20, "cursor": "…" }
```

At most one of `--connections`, `--operation`, `--operations`, `--fetch`.
`--limit` and `--cursor` belong only to `--operations`. Read-only: no provider
call, no secret read, no state write.

`status --operation <id>` renders the same publication view as `publish`: one
read, no polling, no provider call, no send. When the stored state has not
settled it is prefixed with `Last recorded status:`, so a saved `in_flight`
record cannot be read as a live confirmation.

## `fetch`

Local CLI only: there is no Core wire operation, server route or SDK method
for it. It collects one account's posts from the official X data archive
(a user-downloaded zip, or an extracted archive directory) into a
grantdai-data repository, in two phases like `publish`.

```text
syndroo fetch --archive <zip|dir> --target <repo> [options]   # prepare
printf '%s' '{"approvalToken":"…"}' | syndroo fetch --execute  # execute
```

| Option | Effect |
| --- | --- |
| `--archive <path>` | The X data archive: a `.zip` file or an extracted directory. A zip is extracted once into the state root's scratch area; a dry run extracts to a temporary directory instead. |
| `--target <dir>` | The grantdai-data repository (must hold `tweets/zh` and `tweets/en`). |
| `--since <date>` | First JST date (`YYYY-MM-DD`); default is the beginning of time. |
| `--until <date>` | Last JST date, inclusive; default is today (JST). |
| `--editorial <file>` | Agent-supplied JSON keyed by head post id: `slug`, `titleZh`, `titleEn`, `tags`, `enText`, optional `threadEn`, optional approved `zhText` correction. Missing translations become a placeholder in the English draft. |
| `--execute` | Execute a prepared plan; the approval token arrives only inside the stdin JSON document, never from argv or a file. |
| `--request-id <id>` | Stable request identity for this logical call. |
| `--dry-run` | Prepare only; writes no state, and no plan or token is kept. |
| `--yes` | Execute the plan this process just prepared; bypasses no check. |

Prepare freezes the plan (numbering, files, media) and a draft workspace
under the state root. Between the phases only the English drafts and the
video posters inside the drafts may change: execute re-verifies the Chinese
draft hashes, refuses a remaining translation placeholder
(`FETCH_TRANSLATION_PENDING`), re-runs the plan's content checks over the
final drafts (`FETCH_VALIDATION_FAILED`), refuses a missing poster (`FETCH_POSTER_MISSING`) or
media file (`FETCH_MEDIA_MISSING`), and refuses to renumber when the ledger
or repository moved (`FETCH_PLAN_STALE`). A write-phase failure returns
`result.status: "unknown"` (exit `4`); replaying an executed plan's token
returns its recorded result and writes nothing. The import ledger lives in
the state root and is reported by `status --fetch`.

## `daemon`

Local CLI only, like `fetch`: it operates the Draft layer's firing stage and
reaches Core only through the ordinary publish calls. The full contract is
`docs/daemon.md`; the Draft format is `docs/drafts.md`.

```text
syndroo daemon run --drafts <dir>        # foreground, scans every 60 s
syndroo daemon status --drafts <dir>     # running? last scan, pending, missed
syndroo daemon install --drafts <dir>    # launchd agent (macOS)
syndroo daemon uninstall                 # unload and remove the agent
```

A scan publishes a `scheduled` Draft whose instant is due within the
120-second grace window: the body digest captured at scheduling must still
match (a mismatch marks the Draft `changed`, unsent), then an in-process
prepare is executed immediately — the `publish --yes` model, with a stable
per-Draft idempotency key. A Draft older than the grace window is marked
`missed` and is never sent unattended; reschedule it or publish it
deliberately. Only a `succeeded` execution marks the Draft `published` and
writes the operation id back. `daemon run` refuses to start when a live
daemon already holds the folder's `daemon.lock` (`DAEMON_ALREADY_RUNNING`,
exit `2`). The daemon's lock, state file and log live in the draft folder,
never in the state root, and the log never carries credentials or tokens.

Unverified: fixture-tested only; the launchd live acceptance on a Mac has
not been run.

## Credential fields

| Provider | Fields |
| --- | --- |
| `bluesky` | `identifier`, `password` (app password) |
| `devto` | `apiKey` |
| `linkedin` | `client_id`, `client_secret` |
| `threads` | `client_id`, `client_secret` |
| `mastodon` | `instance`, `accessToken` |

`--from-env` reads one variable, `SYNDROO_CREDENTIALS`, holding a strict-JSON
object of those fields. `--credential-file` reads the same object from a file.
Sources are never mixed or guessed.

Mastodon's fields import an access token the instance issued on its
Development settings page (*Preferences → Development → New application*).
Pair the credential source with the machine start —
`connect --input - --from-env` with a `start` document carrying `instance`,
`scopes` and `redirectUri` — and the session completes without a browser; the
token is verified remotely before it is stored. The positional
`connect mastodon` form cannot start a connection, with or without a source.

## JSON output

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
`{ "code", "message", "details"? }` with a static safe message.

One run prints exactly one envelope. `--json --verbose` keeps that single stdout
envelope and writes its extra diagnostics to stderr; the approval token is never
echoed as a second payload. A `prepare` result adds, per preview target, the
frozen provider `preview` (`content` + `fields`) and any `presentation`
(`accountName`, `profileUrl`, `label`); an execution delivery can carry the same
fields plus an optional `diagnostic` (`SafeDiagnostic`: `providerCode`,
`httpStatus`, `message`) on a failure. Those optional fields are a protocol extension, so a
strict older client may reject them.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Handled: a query read, a prepare or execute returned, or a run fully succeeded. A prepare returning `confirmation_required` is `0`. |
| `1` | Local failure or a durability failure. |
| `2` | Usage, configuration, input, authentication or preflight rejection. Nothing sent. |
| `4` | An execution round returned `unknown`. |
| `5` | A human explicitly declined. Nothing sent. |
| `6` | Execution finished and is known not to be fully successful (`failed`/`partial`). |
| `130` | The process stopped on a signal. |

Read `result.status` as well as the code: `0` never means a platform published.

## Retired syntax

There is no top-level `doctor`, `posts`, `skill`, `auth`, `init`, `receipts`,
`retry`, `state` or `local *` command, and no `--no-input`. Commands under
`syndroo server` are a separate workflow. Historical note only.
`--yes` is back in v1 with the narrow auto-confirm meaning documented above.
