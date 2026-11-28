/**
 * Shared types for the collect domain (`packages/core/src/collect/`).
 *
 * Collect is the read-side counterpart of publish: a Source plugin hands
 * Core normalized posts, and this domain turns them into a file plan for a
 * content repository. Everything here is pure — inputs in, plans out. No
 * filesystem, no network, no clock: writing the plan, resolving media bytes
 * and persisting the ledger belong to the runtime adapters and the CLI
 * slice that orchestrates prepare/execute around these functions.
 */

import type { SourceMedia, SourcePost } from "@syndroo/provider-sdk/source";

export type { SourceMedia, SourcePost };

/**
 * One publication unit: a head post plus its self-reply thread parts.
 * `posts` is `[head, ...parts]`, the order every consumer wants.
 */
export type PublicationUnit = {
    head: SourcePost;
    /** Thread parts in reply-chain order, excluding the head. */
    parts: readonly SourcePost[];
    posts: readonly SourcePost[];
};

/**
 * Editorial metadata for one unit, keyed by head post id in a map the
 * caller supplies. Titles, tags and translations are agent-supplied
 * editorial inputs: the domain validates their shape but never invents
 * them. `titleZh` / `titleEn` are the complete frontmatter titles (the
 * live grantdai-data convention carries the file number in the title,
 * e.g. `"31. …"`; the domain writes titles verbatim and does not compose
 * or strip prefixes).
 */
export type EditorialMeta = {
    slug: string;
    titleZh: string;
    titleEn: string;
    tags: readonly string[];
    /** English translation of the head post's text. */
    enText: string;
    /** English translations of the thread parts, in chain order. */
    threadEn?: readonly string[];
    /**
     * Agent-supplied replacement for the head post's Chinese text, when the
     * original needs a correction the source record must not silently
     * absorb (the 2026-11 import's post 68 typo fix is the precedent).
     * Absent means the head's `fullText` is used verbatim.
     */
    zhText?: string;
};

/** One file the plan writes, addressed by its repo-relative path. */
export type PlannedFile = {
    path: string;
    content: string;
};

/**
 * One media file the plan places under `assets/tweets/`.
 *
 * A `poster` entry is the still image a video post's body embeds; its bytes
 * are derived from the media entry it names in `derivedFrom` (a frame of
 * the video), so it carries no `archiveFile` of its own and its `present`
 * mirrors the source media's presence. A `media` entry's `present` is the
 * media resolver's answer for its `archiveFile`; media from a transport
 * that carries no bytes has no `archiveFile` and is never present.
 */
export type PlannedMedia = {
    /** Repo-relative target path, `assets/tweets/<NN>-<k>.<ext>`. */
    target: string;
    postId: string;
    mediaId: string;
    role: "media" | "poster";
    archiveFile?: string;
    derivedFrom?: string;
    present: boolean;
};

/** The complete output of conversion: files to write, media to place. */
export type FilePlan = {
    files: readonly PlannedFile[];
    media: readonly PlannedMedia[];
};

/**
 * The import ledger: head post id → the file number and slug it was
 * published under. Once a post is ledgered its number never changes, which
 * is what makes re-running a period idempotent.
 */
export type LedgerEntry = { number: number; slug: string };
export type Ledger = Readonly<Record<string, LedgerEntry>>;

/** A domain refusal: a stable `code` plus a message safe to surface. */
export class CollectError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
        super(message);
        this.name = "CollectError";
        this.code = code;
    }
}
