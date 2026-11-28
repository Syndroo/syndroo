import { describe, expect, it } from 'vitest';
import { assemble } from '../src/collect/assemble.js';
import type { SourcePost } from '../src/collect/types.js';

/**
 * Thread assembly: exclusions (retweets, replies to others), chain-ordered
 * parts, orphan handling. All posts are synthetic; instants are fixed.
 */

const OWN = '460355240';
const OTHER = '999';

function post(overrides: Partial<SourcePost> & { id: string }): SourcePost {
    return {
        authorId: OWN,
        createdAt: '2026-11-12T00:00:00+09:00',
        fullText: `text of ${overrides.id}`,
        isRetweet: false,
        isQuoteStatus: false,
        media: [],
        ...overrides,
    };
}

describe('assemble', () => {
    it('orders thread parts by the reply chain, never by timestamp', () => {
        const head = post({ id: '100', createdAt: '2026-11-12T03:00:00+09:00' });
        const partA = post({ id: '101', createdAt: '2026-11-12T02:00:00+09:00', inReplyToStatusId: '100', inReplyToUserId: OWN });
        const partB = post({ id: '102', createdAt: '2026-11-12T01:00:00+09:00', inReplyToStatusId: '101', inReplyToUserId: OWN });
        const units = assemble([partB, partA, head], OWN);
        expect(units).toHaveLength(1);
        expect(units[0]?.posts.map((p) => p.id)).toEqual(['100', '101', '102']);
        expect(units[0]?.parts.map((p) => p.id)).toEqual(['101', '102']);
    });

    it('excludes retweets and replies to other users entirely', () => {
        const head = post({ id: '100' });
        const retweet = post({ id: '200', fullText: 'RT @someone: their words', isRetweet: true });
        const replyToOther = post({ id: '300', inReplyToStatusId: '900', inReplyToUserId: OTHER });
        const units = assemble([head, retweet, replyToOther], OWN);
        expect(units.map((u) => u.head.id)).toEqual(['100']);
    });

    it('makes an orphan self-reply (parent outside the window) its own unit', () => {
        const orphan = post({ id: '101', inReplyToStatusId: '100', inReplyToUserId: OWN });
        const units = assemble([orphan], OWN);
        expect(units).toHaveLength(1);
        expect(units[0]?.head.id).toBe('101');
        expect(units[0]?.parts).toEqual([]);
    });

    it('continues a chain with the earliest branch reply and keeps the other as its own unit', () => {
        const head = post({ id: '100', createdAt: '2026-11-12T00:00:00+09:00' });
        const early = post({ id: '101', createdAt: '2026-11-12T01:00:00+09:00', inReplyToStatusId: '100', inReplyToUserId: OWN });
        const late = post({ id: '102', createdAt: '2026-11-12T02:00:00+09:00', inReplyToStatusId: '100', inReplyToUserId: OWN });
        const units = assemble([late, early, head], OWN);
        expect(units).toHaveLength(2);
        expect(units[0]?.posts.map((p) => p.id)).toEqual(['100', '101']);
        expect(units[1]?.posts.map((p) => p.id)).toEqual(['102']);
    });

    it('heads a unit at a self-reply whose parent is an excluded retweet', () => {
        const retweet = post({ id: '100', fullText: 'RT @someone: their words', isRetweet: true });
        const part = post({ id: '101', inReplyToStatusId: '100', inReplyToUserId: OWN });
        const units = assemble([retweet, part], OWN);
        expect(units.map((u) => u.head.id)).toEqual(['101']);
    });

    it('sorts units chronologically by head', () => {
        const later = post({ id: '200', createdAt: '2026-11-13T00:00:00+09:00' });
        const earlier = post({ id: '100', createdAt: '2026-11-12T00:00:00+09:00' });
        const units = assemble([later, earlier], OWN);
        expect(units.map((u) => u.head.id)).toEqual(['100', '200']);
    });
});
