/**
 * Plan validation: the gate that must pass before any byte of a plan is
 * written to a repository.
 *
 * Checks, per file and across the plan:
 *
 * - frontmatter parses in the target format and its `title` is a
 *   double-quoted scalar (an unquoted title with a colon or a quote in it
 *   breaks the site's frontmatter parsing);
 * - every tag is inside the fixed vocabulary;
 * - Chinese and English files pair up by stem, and file numbers run
 *   continuously from the expected start number;
 * - every local image or link target in a body resolves to a media entry
 *   in the plan — a dangling local reference fails the site's import;
 * - the two importer red lines are rejected outright:
 *   1. a linked image whose link target is a local file
 *      (`[![img](local)](local)`) — the importer cannot parse the form
 *      and fails the whole import;
 *   2. a plain (non-image) link to a local media file — media may only
 *      ever be embedded as images, never linked.
 *
 * The result is a list of structured per-file issues; an empty list means
 * the plan may be written. Validation never throws on bad content — bad
 * content is its input, not an exceptional state.
 */

import type { FilePlan } from "./types.js";
import { TAG_VOCABULARY } from "./convert.js";

export type PlanIssue = {
    /** Repo-relative path of the offending file (the plan's first file for plan-level issues). */
    path: string;
    code: string;
    message: string;
};

const FILE_PATH_PATTERN = /^tweets\/(zh|en)\/(\d+)\.([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const LINKED_IMAGE_PATTERN = /\[!\[([^\]]*)\]\(([^)\s]+)\)\]\(([^)\s]+)\)/g;
const IMAGE_PATTERN = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
const LINK_PATTERN = /\[([^\]]*)\]\(([^)\s]+)\)/g;
const MEDIA_EXTENSION_PATTERN = /\.(?:jpe?g|png|gif|webp|mp4|mov)$/i;

function isLocalTarget(target: string): boolean {
    return !/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(target) && !target.startsWith("#") && !target.startsWith("mailto:");
}

/** Resolves a relative target against the directory of `filePath`, repo-relative. */
function resolveTarget(filePath: string, target: string): string {
    const segments = filePath.split("/").slice(0, -1);
    for (const segment of target.split("/")) {
        if (segment === "" || segment === ".") continue;
        if (segment === "..") segments.pop();
        else segments.push(segment);
    }
    return segments.join("/");
}

type Frontmatter = { date: string; title: string; tags: string[] };

/** Parses the exact frontmatter shape `convert` emits; null when it does not parse. */
function parseFrontmatter(content: string): Frontmatter | null {
    if (!content.startsWith("---\n")) return null;
    const end = content.indexOf("\n---\n", 4);
    if (end < 0) return null;
    const lines = content.slice(4, end).split("\n");
    let date: string | undefined;
    let title: string | undefined;
    const tags: string[] = [];
    let inTags = false;
    for (const line of lines) {
        if (line.startsWith("date: ")) {
            date = line.slice(6);
            inTags = false;
        } else if (line === "tags:") {
            inTags = true;
        } else if (inTags && line.startsWith("  - ")) {
            tags.push(line.slice(4));
        } else if (line.startsWith("title: ")) {
            title = line.slice(7);
            inTags = false;
        } else if (line.startsWith("syndication:")) {
            inTags = false;
        }
    }
    if (date === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    if (title === undefined) return null;
    return { date, title, tags };
}

const DOUBLE_QUOTED_PATTERN = /^"(?:[^"\\]|\\.)*"$/;

export function validatePlan(plan: FilePlan, options: { startNumber: number }): PlanIssue[] {
    const issues: PlanIssue[] = [];
    const mediaTargets = new Set(plan.media.map((entry) => entry.target));
    const stems = new Map<string, Set<string>>();
    const numbers: { number: number; path: string }[] = [];

    for (const file of plan.files) {
        const match = FILE_PATH_PATTERN.exec(file.path);
        if (!match) {
            issues.push({ path: file.path, code: "unexpected_path", message: "file path is not tweets/<lang>/<NN>.<slug>.md" });
            continue;
        }
        const [, lang, numberText, slug] = match as unknown as [string, string, string, string];
        const stem = `${numberText}.${slug}`;
        const langs = stems.get(stem) ?? new Set<string>();
        langs.add(lang);
        stems.set(stem, langs);
        numbers.push({ number: Number(numberText), path: file.path });

        const frontmatter = parseFrontmatter(file.content);
        if (!frontmatter) {
            issues.push({ path: file.path, code: "frontmatter_invalid", message: "frontmatter does not parse in the target format" });
            continue;
        }
        if (!DOUBLE_QUOTED_PATTERN.test(frontmatter.title)) {
            issues.push({ path: file.path, code: "title_not_double_quoted", message: "frontmatter title is not a double-quoted scalar" });
        }
        for (const tag of frontmatter.tags) {
            if (!TAG_VOCABULARY.includes(tag)) {
                issues.push({ path: file.path, code: "tag_outside_vocabulary", message: `tag ${tag} is outside the fixed vocabulary` });
            }
        }

        const body = file.content.slice(file.content.indexOf("\n---\n") + 5);
        const checkEmbeddedTarget = (target: string): void => {
            if (!isLocalTarget(target)) return;
            if (!mediaTargets.has(resolveTarget(file.path, target))) {
                issues.push({ path: file.path, code: "missing_media_target", message: `local target ${target} is not in the media plan` });
            }
        };

        // Linked images first: the construct itself is only legitimate
        // with a remote link target (the video-poster form).
        const withoutLinkedImages = body.replace(LINKED_IMAGE_PATTERN, (_whole, _alt: string, imageTarget: string, linkTarget: string) => {
            if (isLocalTarget(linkTarget)) {
                issues.push({
                    path: file.path,
                    code: "linked_image_local_target",
                    message: `linked image target ${linkTarget} is a local file; the importer rejects this construct`,
                });
            }
            checkEmbeddedTarget(imageTarget);
            return "";
        });
        const withoutImages = withoutLinkedImages.replace(IMAGE_PATTERN, (_whole, _alt: string, target: string) => {
            checkEmbeddedTarget(target);
            return "";
        });
        for (const linkMatch of withoutImages.matchAll(LINK_PATTERN)) {
            const target = linkMatch[2] as string;
            if (!isLocalTarget(target)) continue;
            const resolved = resolveTarget(file.path, target);
            if (mediaTargets.has(resolved) || MEDIA_EXTENSION_PATTERN.test(resolved) || resolved.endsWith(".md")) {
                issues.push({
                    path: file.path,
                    code: "local_link_target",
                    message: `plain link target ${target} is a local file; media may only be embedded, never linked`,
                });
            } else {
                issues.push({ path: file.path, code: "missing_media_target", message: `local target ${target} is not in the media plan` });
            }
        }
    }

    for (const [stem, langs] of stems) {
        if (!langs.has("zh") || !langs.has("en")) {
            const present = [...langs][0] as string;
            issues.push({
                path: `tweets/${present}/${stem}.md`,
                code: "unpaired_file",
                message: `stem ${stem} has no ${present === "zh" ? "en" : "zh"} counterpart`,
            });
        }
    }

    numbers.sort((a, b) => a.number - b.number);
    const seenNumbers = new Set<number>();
    for (const entry of numbers) {
        if (seenNumbers.has(entry.number)) continue;
        seenNumbers.add(entry.number);
        const expected = options.startNumber + seenNumbers.size - 1;
        if (entry.number !== expected) {
            issues.push({
                path: entry.path,
                code: "numbering_gap",
                message: `file number ${entry.number} breaks the continuous run from ${options.startNumber} (expected ${expected})`,
            });
        }
    }

    return issues;
}
