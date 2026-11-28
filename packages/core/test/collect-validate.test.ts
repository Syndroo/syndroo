import { describe, expect, it } from 'vitest';
import { validatePlan } from '../src/collect/validate.js';
import type { FilePlan, PlannedFile, PlannedMedia } from '../src/collect/types.js';

/**
 * Plan validation: the two importer red lines get one rejection case each,
 * plus the structural checks (pairing, numbering, frontmatter, dangling
 * media targets). Plans here are hand-built so each case isolates one rule.
 */

function file(number: number, lang: 'zh' | 'en', body: string, title?: string): PlannedFile {
    const content =
        '---\n' +
        'date: 2026-11-12\n' +
        'tags:\n' +
        '  - ai\n' +
        `title: ${title ?? `"${number}. Title"`}\n` +
        'syndication:\n' +
        '  - provider: x\n' +
        '    url: https://x.com/daiyanze/status/100\n' +
        '    accountLabel: "@daiyanze"\n' +
        '---\n' +
        body +
        '\n';
    return { path: `tweets/${lang}/${number}.a-post.md`, content };
}

function plan(files: PlannedFile[], media: PlannedMedia[] = []): FilePlan {
    return { files, media };
}

const photo: PlannedMedia = { target: 'assets/tweets/31-1.jpg', postId: '100', mediaId: 'm1', role: 'media', archiveFile: '100-m1.jpg', present: true };
const video: PlannedMedia = { target: 'assets/tweets/31-1.mp4', postId: '100', mediaId: 'm1', role: 'media', archiveFile: '100-m1.mp4', present: true };

describe('validatePlan', () => {
    it('accepts a well-formed pair with an embedded photo', () => {
        const body = '正文\n\n![配图](../../assets/tweets/31-1.jpg)';
        const issues = validatePlan(plan([file(31, 'zh', body), file(31, 'en', body)], [photo]), { startNumber: 31 });
        expect(issues).toEqual([]);
    });

    it('rejects red line 1: a linked image pointing at a local file', () => {
        const body = '正文\n\n[![配图](../../assets/tweets/31-1.jpg)](../../assets/tweets/31-1.mp4)';
        const issues = validatePlan(plan([file(31, 'zh', body), file(31, 'en', body)], [photo, video]), { startNumber: 31 });
        expect(issues.map((i) => i.code)).toEqual(['linked_image_local_target', 'linked_image_local_target']);
        expect(issues[0]?.path).toBe('tweets/zh/31.a-post.md');
    });

    it('rejects red line 2: a plain link to a local media file', () => {
        const body = '正文\n\n[视频](../../assets/tweets/31-1.mp4)';
        const issues = validatePlan(plan([file(31, 'zh', body), file(31, 'en', body)], [video]), { startNumber: 31 });
        expect(issues.map((i) => i.code)).toEqual(['local_link_target', 'local_link_target']);
    });

    it('accepts the legitimate video form: poster image linked to the remote X post', () => {
        const body = '正文\n\n[![配图](../../assets/tweets/31-1.jpg)](https://x.com/daiyanze/status/100)';
        const issues = validatePlan(plan([file(31, 'zh', body), file(31, 'en', body)], [photo]), { startNumber: 31 });
        expect(issues).toEqual([]);
    });

    it('flags an embedded image that is not in the media plan', () => {
        const body = '正文\n\n![配图](../../assets/tweets/31-9.jpg)';
        const issues = validatePlan(plan([file(31, 'zh', body), file(31, 'en', body)]), { startNumber: 31 });
        expect(issues.map((i) => i.code)).toEqual(['missing_media_target', 'missing_media_target']);
    });

    it('flags an unpaired stem and a numbering gap', () => {
        const issues = validatePlan(plan([file(31, 'zh', '正文'), file(33, 'zh', '正文'), file(33, 'en', 'Body')]), { startNumber: 31 });
        const codes = issues.map((i) => i.code);
        expect(codes).toContain('unpaired_file');
        expect(codes).toContain('numbering_gap');
    });

    it('flags a title that is not double-quoted', () => {
        const issues = validatePlan(plan([file(31, 'zh', '正文', '31. Title'), file(31, 'en', 'Body')]), { startNumber: 31 });
        expect(issues.map((i) => i.code)).toEqual(['title_not_double_quoted']);
    });
});
