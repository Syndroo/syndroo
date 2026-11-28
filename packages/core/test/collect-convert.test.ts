import { describe, expect, it } from 'vitest';
import { assemble } from '../src/collect/assemble.js';
import { convert } from '../src/collect/convert.js';
import { validatePlan } from '../src/collect/validate.js';
import { CollectError } from '../src/collect/types.js';
import type { EditorialMeta, SourcePost } from '../src/collect/types.js';

/**
 * Conversion shape: exact file bytes for the small cases, the quote and
 * video body rules, media numbering across a thread, and the editorial
 * refusals. The 47-post byte-for-byte proof lives in the golden test.
 */

const OWN = '460355240';

function post(overrides: Partial<SourcePost> & { id: string }): SourcePost {
    return {
        authorId: OWN,
        createdAt: '2026-11-12T07:16:01+09:00',
        fullText: `text of ${overrides.id}`,
        isRetweet: false,
        isQuoteStatus: false,
        media: [],
        ...overrides,
    };
}

function meta(overrides: Partial<EditorialMeta> = {}): EditorialMeta {
    return {
        slug: 'a-post',
        titleZh: '31. 中文标题',
        titleEn: '31. English title',
        tags: ['ai'],
        enText: 'English text.',
        ...overrides,
    };
}

const present = (): boolean => true;

describe('convert', () => {
    it('emits the exact bilingual file pair for a plain post', () => {
        const head = post({ id: '100', fullText: '中文正文' });
        const plan = convert(assemble([head], OWN), {
            editorial: { '100': meta() },
            startNumber: 31,
            username: 'daiyanze',
            mediaPresent: present,
        });
        expect(plan.media).toEqual([]);
        expect(plan.files.map((f) => f.path)).toEqual(['tweets/zh/31.a-post.md', 'tweets/en/31.a-post.md']);
        expect(plan.files[0]?.content).toBe(
            '---\n' +
                'date: 2026-11-12\n' +
                'tags:\n' +
                '  - ai\n' +
                'title: "31. 中文标题"\n' +
                'syndication:\n' +
                '  - provider: x\n' +
                '    url: https://x.com/daiyanze/status/100\n' +
                '    accountLabel: "@daiyanze"\n' +
                '---\n' +
                '中文正文\n',
        );
        expect(plan.files[1]?.content.endsWith('English text.\n')).toBe(true);
        expect(validatePlan(plan, { startNumber: 31 })).toEqual([]);
    });

    it('opens a quote post with the standalone social link and never copies quoted text', () => {
        const head = post({
            id: '100',
            fullText: '我的看法',
            isQuoteStatus: true,
            quotedStatusId: '777',
            quotedUrl: 'https://x.com/other/status/777',
        });
        const plan = convert(assemble([head], OWN), {
            editorial: { '100': meta({ enText: 'My take.' }) },
            startNumber: 31,
            username: 'daiyanze',
            mediaPresent: present,
        });
        const zh = plan.files[0]?.content ?? '';
        expect(zh).toContain('---\n[https://x.com/other/status/777](https://x.com/other/status/777)\n\n我的看法\n');
    });

    it('embeds a video poster linked to the X post, and plans both the video and the poster', () => {
        const head = post({
            id: '100',
            fullText: '看视频',
            media: [{ kind: 'video', mediaId: 'm1', remoteUrl: 'https://video.twimg.com/v.mp4', archiveFile: '100-m1.mp4' }],
        });
        const plan = convert(assemble([head], OWN), {
            editorial: { '100': meta({ enText: 'Watch.' }) },
            startNumber: 31,
            username: 'daiyanze',
            mediaPresent: present,
        });
        const zh = plan.files[0]?.content ?? '';
        expect(zh).toContain('[![配图](../../assets/tweets/31-1.jpg)](https://x.com/daiyanze/status/100)');
        expect(zh).not.toContain('31-1.mp4');
        expect(plan.media.map((m) => [m.target, m.role])).toEqual([
            ['assets/tweets/31-1.mp4', 'media'],
            ['assets/tweets/31-1.jpg', 'poster'],
        ]);
        expect(validatePlan(plan, { startNumber: 31 })).toEqual([]);
    });

    it('numbers media across the whole unit and places each block after its own post', () => {
        const head = post({
            id: '100',
            fullText: '头',
            media: [{ kind: 'photo', mediaId: 'm1', remoteUrl: 'https://pbs.twimg.com/media/A.jpg', archiveFile: '100-m1.jpg' }],
        });
        const part = post({
            id: '101',
            fullText: '第二段',
            inReplyToStatusId: '100',
            inReplyToUserId: OWN,
            media: [{ kind: 'photo', mediaId: 'm2', remoteUrl: 'https://pbs.twimg.com/media/B.png', archiveFile: '101-m2.png' }],
        });
        const plan = convert(assemble([head, part], OWN), {
            editorial: { '100': meta({ enText: 'Head.', threadEn: ['Part two.'] }) },
            startNumber: 31,
            username: 'daiyanze',
            mediaPresent: present,
        });
        const zh = plan.files[0]?.content ?? '';
        expect(zh).toContain('头\n\n![配图](../../assets/tweets/31-1.jpg)\n\n第二段\n\n![配图](../../assets/tweets/31-2.png)\n');
        expect(plan.media.map((m) => m.target)).toEqual(['assets/tweets/31-1.jpg', 'assets/tweets/31-2.png']);
    });

    it('uses the editorial zhText correction when one is supplied', () => {
        const head = post({ id: '100', fullText: '有错字的原文' });
        const plan = convert(assemble([head], OWN), {
            editorial: { '100': meta({ zhText: '改好的原文' }) },
            startNumber: 31,
            username: 'daiyanze',
            mediaPresent: present,
        });
        expect(plan.files[0]?.content).toContain('改好的原文\n');
        expect(plan.files[0]?.content).not.toContain('有错字');
    });

    it('refuses missing editorial, bad tags and missing thread translations', () => {
        const head = post({ id: '100' });
        const part = post({ id: '101', inReplyToStatusId: '100', inReplyToUserId: OWN });
        const units = assemble([head, part], OWN);
        const base = { startNumber: 31, username: 'daiyanze', mediaPresent: present };
        expect(() => convert(units, { ...base, editorial: {} })).toThrowError(
            expect.objectContaining({ code: 'missing_editorial' }),
        );
        expect(() => convert(units, { ...base, editorial: { '100': meta({ tags: ['nope'], threadEn: ['x'] }) } })).toThrowError(
            expect.objectContaining({ code: 'invalid_tags' }),
        );
        expect(() => convert(units, { ...base, editorial: { '100': meta() } })).toThrowError(
            expect.objectContaining({ code: 'missing_thread_translation' }),
        );
        try {
            convert(units, { ...base, editorial: {} });
            expect.unreachable();
        } catch (error) {
            expect(error).toBeInstanceOf(CollectError);
        }
    });
});
