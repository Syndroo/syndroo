import { describe, expect, it } from 'vitest';
import { assemble } from '../src/collect/assemble.js';
import { assignNumbers, ledgerNumber } from '../src/collect/ledger.js';
import type { Ledger, SourcePost } from '../src/collect/types.js';

/**
 * Ledger assignment: fresh numbers above the repo maximum, ledgered posts
 * immutable, and the idempotency property — the same input run twice
 * assigns nothing the second time.
 */

const OWN = '460355240';

function post(id: string, createdAt: string): SourcePost {
    return {
        id,
        authorId: OWN,
        createdAt,
        fullText: `text of ${id}`,
        isRetweet: false,
        isQuoteStatus: false,
        media: [],
    };
}

const units = assemble(
    [post('102', '2026-11-14T00:00:00+09:00'), post('100', '2026-11-12T00:00:00+09:00'), post('101', '2026-11-13T00:00:00+09:00')],
    OWN,
);
const slugFor = (id: string): string => `slug-${id}`;

describe('assignNumbers', () => {
    it('numbers new units chronologically from above the repo maximum', () => {
        const result = assignNumbers({ units, ledger: {}, repoMaxNumber: 30, slugFor });
        expect(result.assignments).toEqual([
            { postId: '100', number: 31, slug: 'slug-100' },
            { postId: '101', number: 32, slug: 'slug-101' },
            { postId: '102', number: 33, slug: 'slug-102' },
        ]);
        expect(ledgerNumber(result.ledger, '101')).toBe(32);
    });

    it('is idempotent: the same input twice assigns nothing new', () => {
        const first = assignNumbers({ units, ledger: {}, repoMaxNumber: 30, slugFor });
        const second = assignNumbers({ units, ledger: first.ledger, repoMaxNumber: 33, slugFor });
        expect(second.assignments).toEqual([]);
        expect(second.ledger).toEqual(first.ledger);
    });

    it('keeps ledgered numbers, numbers the rest above the ledger maximum, and never mutates its input', () => {
        const existing: Ledger = { '101': { number: 41, slug: 'slug-101' } };
        const result = assignNumbers({ units, ledger: existing, repoMaxNumber: 30, slugFor });
        expect(result.assignments).toEqual([
            { postId: '100', number: 42, slug: 'slug-100' },
            { postId: '102', number: 43, slug: 'slug-102' },
        ]);
        expect(ledgerNumber(result.ledger, '101')).toBe(41);
        expect(existing).toEqual({ '101': { number: 41, slug: 'slug-101' } });
    });
});
