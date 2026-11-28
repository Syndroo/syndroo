/**
 * Conversion: publication units in, a grantdai-data file plan out.
 *
 * The output format is the one verified live in the 2026-11-12 → 2026-11-26
 * import (files 31–77 on grant-dai.com); the golden test in
 * `test/collect-golden.test.ts` pins it byte-for-byte. The rules that
 * matter:
 *
 * - One unit becomes a bilingual pair, `tweets/zh/<NN>.<slug>.md` and
 *   `tweets/en/<NN>.<slug>.md`, numbered from the caller's start number in
 *   unit order. Frontmatter: `date` is the head post's JST calendar date,
 *   `title` is double-quoted, `tags` come from the fixed vocabulary, and
 *   `syndication` points at the head post on X.
 * - The Chinese body is the author's own text, verbatim: head text (or the
 *   editorial `zhText` correction), then thread parts as separate
 *   paragraphs in chain order. The English body is the editorial
 *   translation, head and parts alike — the domain never translates.
 * - A quote post's body opens with the standalone social link
 *   `[<quotedUrl>](<quotedUrl>)` as its own paragraph. The site upgrades a
 *   paragraph holding only that link into the official X embed card; the
 *   quoted text itself is never copied into the file.
 * - Media are planned under `assets/tweets/<NN>-<k>.<ext>`, numbered
 *   across the whole unit in post order, and embedded after the text of
 *   the post that carries them via the relative path
 *   `../../assets/tweets/<file>`.
 * - A video (or animated GIF) is never linked as a local file: the body
 *   embeds its poster image linked to the post on X. The
 *   `[![img](local)](local)` construct is doubly forbidden — the site
 *   importer rejects it and fails the whole import (verified 2026-11-27).
 */

import type { EditorialMeta, FilePlan, PlannedMedia, PublicationUnit, SourceMedia, SourcePost } from "./types.js";
import { CollectError } from "./types.js";

/** The fixed tag vocabulary of the target repository. */
export const TAG_VOCABULARY: readonly string[] = ["ai", "agents", "engineering", "society", "games"];

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type ConvertOptions = {
    /** Editorial metadata keyed by head post id. */
    editorial: Readonly<Record<string, EditorialMeta>>;
    /** Number of the first unit; the rest follow in unit order. */
    startNumber: number;
    /** The account's X username, used for status URLs and the syndication label. */
    username: string;
    /** Resolves whether an archive media entry's bytes are available. */
    mediaPresent: (archiveFile: string) => boolean;
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

const JST_DATE = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
});

/** The Asia/Tokyo calendar date (`YYYY-MM-DD`) of an ISO instant. */
/** The Asia/Tokyo calendar date (YYYY-MM-DD) of an ISO instant. */
export function jstDate(iso: string): string {
    const parts: Record<string, string> = {};
    for (const part of JST_DATE.formatToParts(new Date(iso))) parts[part.type] = part.value;
    return `${parts["year"]}-${parts["month"]}-${parts["day"]}`;
}

/** YAML double-quoted scalar: backslash first, then the quote itself. */
function yamlDoubleQuote(value: string): string {
    return '"' + value.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function statusUrl(username: string, postId: string): string {
    return `https://x.com/${username}/status/${postId}`;
}

function mediaExtension(media: SourceMedia): string {
    const named = media.archiveFile ?? media.remoteUrl;
    const path = named.split(/[?#]/, 1)[0] as string;
    const dot = path.lastIndexOf(".");
    if (dot < 0 || dot === path.length - 1) {
        throw new CollectError("media_extension_unknown", `media ${media.mediaId} carries no file extension`);
    }
    return path.slice(dot + 1).toLowerCase();
}

/** One post's planned media plus its body block, rendered per language. */
type MediaBlock = {
    planned: readonly PlannedMedia[];
    /** The block's lines for one language, or null when the post has no media. */
    block: (alt: string) => string | null;
};

/** Plans one post's media, continuing the unit's media numbering at `nextIndex`. */
function planMedia(post: SourcePost, number: number, nextIndex: number, options: ConvertOptions): MediaBlock & { nextIndex: number } {
    const planned: PlannedMedia[] = [];
    const renderers: ((alt: string) => string)[] = [];
    let k = nextIndex;
    for (const media of post.media) {
        k += 1;
        const target = `assets/tweets/${pad2(number)}-${k}.${mediaExtension(media)}`;
        const present = media.archiveFile !== undefined ? options.mediaPresent(media.archiveFile) : false;
        planned.push({
            target,
            postId: post.id,
            mediaId: media.mediaId,
            role: "media",
            ...(media.archiveFile !== undefined ? { archiveFile: media.archiveFile } : {}),
            present,
        });
        if (media.kind === "photo") {
            renderers.push((alt) => `![${alt}](../../${target})`);
        } else {
            // Video / animated GIF: embed the poster, linked to the post on
            // X — never a local video file, never a linked local image.
            const posterTarget = `assets/tweets/${pad2(number)}-${k}.jpg`;
            planned.push({
                target: posterTarget,
                postId: post.id,
                mediaId: media.mediaId,
                role: "poster",
                derivedFrom: target,
                present,
            });
            const postUrl = statusUrl(options.username, post.id);
            renderers.push((alt) => `[![${alt}](../../${posterTarget})](${postUrl})`);
        }
    }
    return {
        planned,
        block: (alt) => (renderers.length > 0 ? renderers.map((render) => render(alt)).join("\n") : null),
        nextIndex: k,
    };
}

function frontmatter(head: SourcePost, title: string, tags: readonly string[], username: string): string {
    const lines = [
        "---",
        `date: ${jstDate(head.createdAt)}`,
        "tags:",
        ...tags.map((tag) => `  - ${tag}`),
        `title: ${yamlDoubleQuote(title)}`,
        "syndication:",
        "  - provider: x",
        `    url: ${statusUrl(username, head.id)}`,
        `    accountLabel: ${yamlDoubleQuote("@" + username)}`,
        "---",
    ];
    return lines.join("\n");
}

function checkEditorial(unit: PublicationUnit, meta: EditorialMeta | undefined): EditorialMeta {
    const headId = unit.head.id;
    if (!meta) {
        throw new CollectError("missing_editorial", `no editorial metadata for post ${headId}`);
    }
    if (!SLUG_PATTERN.test(meta.slug)) {
        throw new CollectError("invalid_slug", `slug for post ${headId} is not a lowercase hyphenated slug: ${meta.slug}`);
    }
    if (meta.tags.length === 0 || meta.tags.some((tag) => !TAG_VOCABULARY.includes(tag))) {
        throw new CollectError("invalid_tags", `tags for post ${headId} must be a non-empty subset of ${TAG_VOCABULARY.join("/")}`);
    }
    if ((meta.threadEn?.length ?? 0) !== unit.parts.length) {
        throw new CollectError(
            "missing_thread_translation",
            `post ${headId} has ${unit.parts.length} thread part(s) but ${meta.threadEn?.length ?? 0} English translation(s)`,
        );
    }
    return meta;
}

export function convert(units: readonly PublicationUnit[], options: ConvertOptions): FilePlan {
    const files: FilePlan["files"][number][] = [];
    const media: PlannedMedia[] = [];
    const seenSlugs = new Set<string>();

    units.forEach((unit, index) => {
        const number = options.startNumber + index;
        const meta = checkEditorial(unit, options.editorial[unit.head.id]);
        if (seenSlugs.has(meta.slug)) {
            throw new CollectError("duplicate_slug", `slug ${meta.slug} is used by more than one unit`);
        }
        seenSlugs.add(meta.slug);
        const stem = `${pad2(number)}.${meta.slug}`;

        // Media are planned once per unit; only their body rendering (the
        // alt text) differs between languages.
        const blocks: MediaBlock[] = [];
        let nextIndex = 0;
        for (const post of unit.posts) {
            const planned = planMedia(post, number, nextIndex, options);
            blocks.push(planned);
            media.push(...planned.planned);
            nextIndex = planned.nextIndex;
        }

        for (const lang of ["zh", "en"] as const) {
            const alt = lang === "zh" ? "配图" : "Image";
            const parts: string[] = [];
            const head = unit.head;
            if (head.isQuoteStatus && head.quotedUrl) {
                // Standalone social link: the paragraph holds only this
                // link, so the site upgrades it to the official embed card.
                parts.push(`[${head.quotedUrl}](${head.quotedUrl})`);
            }
            parts.push(lang === "zh" ? (meta.zhText ?? head.fullText) : meta.enText);
            const headBlock = (blocks[0] as MediaBlock).block(alt);
            if (headBlock !== null) parts.push(headBlock);
            unit.parts.forEach((part, partIndex) => {
                parts.push(lang === "zh" ? part.fullText : (meta.threadEn as readonly string[])[partIndex] as string);
                const block = (blocks[partIndex + 1] as MediaBlock).block(alt);
                if (block !== null) parts.push(block);
            });

            const title = lang === "zh" ? meta.titleZh : meta.titleEn;
            const content = `${frontmatter(head, title, meta.tags, options.username)}\n${parts.join("\n\n")}\n`;
            files.push({ path: `tweets/${lang}/${stem}.md`, content });
        }
    });

    return { files, media };
}
