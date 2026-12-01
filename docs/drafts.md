# Drafts

A Draft is the editable source of a Post before anything is prepared: one
Markdown file in a folder the operator owns. The folder is the draft box.
There is no database and no second copy of the content — the file is the
state, and every status change is written back into it.

The Draft layer lives in the public package `@syndroo/drafts`. It is a
host-side layer: shells (the future desktop app, a TUI, an agent) read and
write Draft files through it, compile a Draft into the `PostDocument` the
publish flow already accepts, and hand that document to Core. The layer
itself publishes nothing and holds no credentials.

> **Status.** The Draft layer is built and tested, and the local daemon
> that fires scheduled Drafts is built with it ([daemon.md](daemon.md)):
> `syndroo daemon run --drafts <folder>` scans the folder every minute and
> publishes due Drafts through Core. The daemon is fixture-tested against
> a fake provider; its launchd live acceptance on a Mac is still pending,
> so a `scheduled_at` instant is only known to fire once that acceptance
> has run on a real machine.

## File format

```markdown
---
id: 2026-11-30-release-notes
targets:
  - provider: bluesky
  - provider: devto
    title: "Release notes"
    tags:
      - release
scheduled_at: 2026-11-30T09:00:00+09:00
status: scheduled
content_digest: 9f2c…
---

The shared body of the post. For DEV.to this text also becomes the
article body unless the target overrides it.
```

### Frontmatter fields

| Field | Meaning |
| --- | --- |
| `id` | The Draft's stable identifier, chosen by the author or the creating shell. |
| `targets` | A list of target entries, one per destination (below). |
| `scheduled_at` | The intended send instant (ISO 8601 with an offset), set by scheduling. Absent while unscheduled. |
| `status` | One of `draft`, `scheduled`, `published`, `failed`, `missed`, `changed`. |
| `content_digest` | The SHA-256 hex digest of the body, captured at scheduling time. |
| `operation_id` | The Core operation id, written back after a successful publish. |

Any other top-level key is preserved untouched, in its original position,
across every read and write: shells may keep their own fields in the same
file.

### Target entries

Each entry names a `provider` and may name a `connection` (the connection id
from the local runtime; omit it to use the provider's default connection).
Every remaining entry field is platform material, following the same
conventions the providers freeze from today:

- **Shared body** — the Markdown body is the post text for text providers
  and the article body for DEV.to.
- **Per-target text override** — a `text` entry replaces the shared body for
  that target. For Threads it compiles to the `text` publish option and for
  LinkedIn to the `commentary` option, matching those providers' contracts;
  for Bluesky and Mastodon it is a per-target content override.
- **DEV.to** — `title` is required; `tags`, `canonical_url` and `description`
  are optional; a `body_markdown` entry overrides the shared body for the
  article. DEV.to drafts (`published: false`) are refused, as the provider
  does not support them.
- **Mastodon** — a `visibility` entry is required by the provider contract.
- **LinkedIn** — `visibility` is required; `author` accepts only `member`;
  `distribution` passes through as an object.

Compilation never invents a value a provider requires: a missing
`visibility` or `title` is a validation error, not a default.

### The body and the digest

The *effective body* is the file body with blank lines at its edges removed;
interior content is preserved exactly. The digest and compilation both use
the effective body, so reflowing blank lines around the text never changes
a Draft's identity. Scheduling stores `content_digest` next to
`scheduled_at`; before a scheduled Draft is sent, the firing stage
recomputes the digest — a mismatch means the content changed after
scheduling and the Draft must not be sent as-is.

### Frontmatter subset

The repository carries no YAML dependency, so the layer parses a deliberate
subset: block mappings with two-space indentation, block sequences of
scalars or mappings, flow sequences of scalars (`[a, b]`), and plain,
single-quoted or double-quoted scalars typed as string, number, boolean or
null. Anchors, tags, block scalars, flow mappings and tabs are refused with
a parse error rather than guessed at. Writing is canonical: two-space
indentation, strings quoted only when they would not survive as plain
scalars. A file is byte-stable across a parse/write round trip once it has
been written by the layer.

## Lifecycle

```text
draft ──schedule──▶ scheduled ──publish──▶ published
  ▲                    │
  │                    ├── send failure ──▶ failed
  │                    ├── instant passed unsent ──▶ missed
  │                    └── body edited after scheduling ──▶ changed
  └────── return to draft (from scheduled, changed, failed or missed)
```

- `schedule` moves `draft` (or a returned `changed`/`failed`/`missed`
  Draft) to `scheduled`, storing the instant and the digest together.
- `changed`, `failed` and `missed` Drafts may be rescheduled — scheduling
  again captures a fresh digest — or returned to `draft`, which clears the
  instant and the digest.
- `published` is terminal. After a successful publish the host records the
  Core operation id in `operation_id`; the per-target post URLs remain in
  Core's operation record, not in the file.

## Validation

Validation mirrors each provider's own preflight rules and reports two
severities: `error` (the provider would refuse this Draft) and `deferred`
(a rule the layer cannot settle locally, which the provider still enforces
at prepare time).

| Provider | Checked locally | Deferred |
| --- | --- | --- |
| Bluesky | Text present; at most 300 graphemes and 3000 UTF-8 bytes — the provider's own exported limits, pinned against its package by a test | — |
| Mastodon | Text present; `visibility` present; code-point count against the instance limit when the caller supplies it | The character limit is per-instance and learned by the provider at connect time; without it the length verdict is deferred |
| Threads | Text present | The upstream text maximum is unresolved in the provider, so no local length verdict exists |
| LinkedIn | Commentary present; `visibility` present; `author` is `member` when given | The upstream commentary maximum is unresolved, as with Threads |
| DEV.to | `title` present; body present; `tags` a list of non-empty strings when given; `published: false` refused | — |
| Unknown provider | The generic mapping compiles | Every platform rule is deferred to that provider |

Draft-level checks cover a missing `id`, missing targets, an unknown
`status`, and — for a `scheduled` Draft — a parseable `scheduled_at` plus a
captured `content_digest`.

## Package surface

`@syndroo/drafts` exports the file model (`parseDraftFile`,
`renderDraftFile`, `readDraftFile`, `writeDraftFile`, `listDraftFiles`),
the lifecycle operations (`scheduleDraft`, `unscheduleDraft`,
`transitionDraft`, `markChanged`, `markMissed`, `markFailed`,
`recordPublished`), digest helpers (`contentDigestOf`, `verifyDraftDigest`),
the compiler (`compileDraft`) and the validator (`validateDraft`), plus the
frontmatter subset (`parseFrontmatter`, `renderFrontmatter`) for shells
that need it directly. The package also carries the daemon engine
(`scanDraftsOnce`, `runDaemon`, `readDaemonStatus`) and the launchd
install surface (`renderDaemonPlist`, `installDaemon`, `uninstallDaemon`)
documented in [daemon.md](daemon.md); the daemon publishes only through a
publish function the host supplies, so the package still holds no
credentials and no Core runtime. The package has no runtime dependencies;
it imports Core's protocol types only, so hosts compose it next to the
local runtime without pulling Core into a second artifact.
