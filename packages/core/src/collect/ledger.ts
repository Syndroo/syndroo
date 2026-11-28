/**
 * The import ledger: which head posts already own a file number.
 *
 * Pure functions over the ledger record. `assignNumbers` is idempotent by
 * construction: a ledgered post keeps its number and slug forever, new
 * numbers start above both the repository's current maximum and the
 * ledger's own maximum, and units are numbered in the (chronological)
 * order `assemble` returned. Running the same period twice therefore
 * assigns nothing the second time and returns an equal ledger.
 */

import type { Ledger, LedgerEntry, PublicationUnit } from "./types.js";

export type NumberAssignment = { postId: string; number: number; slug: string };

export type AssignNumbersInput = {
    units: readonly PublicationUnit[];
    ledger: Ledger;
    /** The highest file number already present in the target repository. */
    repoMaxNumber: number;
    /** Resolves the slug a unit will publish under (its editorial slug). */
    slugFor: (headPostId: string) => string;
};

export type AssignNumbersResult = {
    /** The updated ledger (a new object; the input is never mutated). */
    ledger: Ledger;
    /** Only the assignments this call made, in unit order. */
    assignments: readonly NumberAssignment[];
};

export function assignNumbers(input: AssignNumbersInput): AssignNumbersResult {
    let next = Math.max(input.repoMaxNumber, 0, ...Object.values(input.ledger).map((entry) => entry.number)) + 1;
    const updated: Record<string, LedgerEntry> = { ...input.ledger };
    const assignments: NumberAssignment[] = [];
    for (const unit of input.units) {
        const postId = unit.head.id;
        if (updated[postId]) continue;
        const slug = input.slugFor(postId);
        const entry: LedgerEntry = { number: next, slug };
        updated[postId] = entry;
        assignments.push({ postId, number: next, slug });
        next += 1;
    }
    return { ledger: updated, assignments };
}

/** The number a post was ledgered under, or undefined when un-ledgered. */
export function ledgerNumber(ledger: Ledger, postId: string): number | undefined {
    return ledger[postId]?.number;
}
