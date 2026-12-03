# The local daemon

The daemon is the firing stage of the [Draft layer](drafts.md): a long-lived
local process that watches one draft folder and publishes each scheduled
Draft when its instant arrives. It is how a local schedule is carried —
CONTEXT.md's scheduling rule names the local daemon and the retained remote
path as the two carriers, and this is the local one.

```bash
syndroo daemon run --drafts ~/drafts        # foreground, until Ctrl-C
syndroo daemon status --drafts ~/drafts     # is it running? what is pending?
syndroo daemon install --drafts ~/drafts    # launchd agent (macOS)
syndroo daemon uninstall                    # unload and remove the agent
```

> **Status.** The daemon is built and fixture-tested: its scan, digest gate,
> missed rule, single-instance lock, plist generation and install/uninstall
> file effects are covered by unit tests, and one full scan is covered end
> to end against the deterministic fake provider (a due Draft published, an
> edited Draft marked `changed`, an overdue Draft marked `missed`, exactly
> one provider request). **The launchd live acceptance on a Mac has not been
> run yet** — the four real-machine checks (scheduled post fires with every
> window closed, an edited Draft is not sent, uninstall stops it, a reboot
> restarts it) are pending, and no real account has been published to by the
> daemon.

## How a scan works

Every 60 seconds (`DAEMON_SCAN_INTERVAL_MS`) the daemon scans the folder and
classifies each `scheduled` Draft against the scan instant:

| Situation | Outcome |
| --- | --- |
| Instant is in the future | Left alone; counts as pending |
| Due, within the grace window | Digest gate, then publish (below) |
| Older than the grace window | Marked `missed`; **never sent unattended** |
| Body edited after scheduling | Marked `changed`; not sent |
| Delivery attempted and failed | Marked `failed`, with the failure's stable code as the reason |

**The grace window is 120 seconds** (`DAEMON_MISSED_GRACE_MS`, two scan
cycles), a named constant in `@syndroo/drafts`, in the tests and here. A
running daemon sees a due Draft at most one cycle late, so two cycles of
slack absorbs scan jitter — and nothing more. A Draft whose instant passed
while the machine slept or the daemon was down is older than the window by
the time any scan sees it: it is marked `missed` and waits for a human to
reschedule it or send it deliberately. Waking up never produces a burst of
late posts.

**The digest gate.** Scheduling captured the body's SHA-256 into the Draft's
`content_digest`. Before sending, the daemon recomputes it: a mismatch (or a
missing digest) marks the Draft `changed` and nothing is sent. Edge
blank-line reflows do not change the digest; any character edit does.

**Publishing.** A Draft that passes the gate is compiled to a PostDocument
and published through Core in the same process: a prepare, immediately
followed by execute of the intent that prepare just froze — the
`publish --yes` model. The daemon's per-Draft idempotency key is stable
(`daemon:<draft id>:<scheduled instant, normalized to UTC>`), so a daemon
that crashes between execute and write-back replays the same logical call
after restart instead of sending twice. The instant is normalized because
Core's idempotency-key alphabet excludes `+`: the same instant written
with a `+09:00` offset or a `Z` must produce the same key. Only an execution status of `succeeded` marks the Draft
`published` and writes the Core operation id into `operation_id`; any other
outcome marks it `failed` with the reason recorded in the log. One Draft's
failure never stops the scan.

## The daemon's own files

Everything the daemon keeps lives in the draft folder, next to the Drafts —
never in the runtime state root, whose lock is a separate domain:

| File | Contents |
| --- | --- |
| `daemon.lock` | The single-instance record (`pid`, start instant). A live holder refuses a second `daemon run`; a dead holder's lock is stale and reclaimed; a lock with no readable owner record is fail-closed — the daemon refuses and never deletes it. |
| `daemon-state.json` | The last scan's record: daemon pid, start instant, last scan instant, pending count, missed count. `daemon status` reads it. |
| `daemon.log` | One line per disposition (published / changed / missed / failed, with the operation id or the stable reason code) plus a summary line per scan. It never contains credentials or approval tokens — the publish composition spends the token inside the CLI process and the daemon layer never sees it. |

`daemon status` decides "running" from the lock holder's liveness, not from
the state file: a crashed daemon leaves a state file behind, and status does
not call it alive. A folder the daemon never ran in reports `not running`
with zero counts; status is a successful answer, never an error.

## launchd (macOS)

`daemon install` writes `~/Library/LaunchAgents/com.syndroo.daemon.plist`
and loads it with `launchctl load`; `daemon uninstall` unloads it and
removes the file. The plist freezes the install-time resolutions, because
launchd starts the agent with no user PATH and an arbitrary working
directory:

- `ProgramArguments` is the **absolute** Node path (`process.execPath` of
  the installing process) and the **absolute** installed CLI entry
  (`dist/bin.js`), followed by `daemon run --drafts <absolute folder>` — and
  a `--config` when install ran against an existing configuration file, so
  the agent uses the same configuration the operator installed from.
- Install validates before writing: both paths must exist as files, the
  Node version must be at or above the repository engine floor
  (`>=24.19.0` — the daemon and the CLI must be the same Node), and the
  draft folder must exist.
- `RunAtLoad` starts the daemon at login; `KeepAlive` restarts it if it
  ever exits.
- `WorkingDirectory` is `/`, a state-neutral directory: nothing the daemon
  does may depend on where launchd happened to start it.
- `StandardOutPath` and `StandardErrorPath` both point at the draft
  folder's `daemon.log`, beside the daemon's own scan log lines.

On any platform other than macOS, install still validates and writes the
plist — generation is testable everywhere — and reports the `launchctl`
call as not run. Activation is a Mac act, and so is the live acceptance
above.

## Relationship to the other surfaces

The daemon is one consumer of the Draft layer, composed by the CLI: the
engine (scan loop, classification, lock, state, log, plist) lives in
`@syndroo/drafts` next to the format it serves, and the CLI contributes the
command registration plus the publish composition from the local runtime.
The TUI and desktop surfaces will read the same state file and log rather
than growing a second daemon protocol.
