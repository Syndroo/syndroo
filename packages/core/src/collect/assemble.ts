/**
 * Thread assembly: normalized posts in, publication units out.
 *
 * Rules (the ones the verified 2026-11 import applied by hand):
 *
 * - Retweets are excluded entirely; a pure repost is never a unit.
 * - Replies to other users are excluded entirely: they are conversation
 *   fragments, not publications. A post counts as one only when it carries
 *   an `inReplyToUserId` different from the account's own id.
 * - A self-reply whose parent is in the input set joins that parent's
 *   chain. Parts are ordered by the reply chain itself — each part's
 *   `inReplyToStatusId` must point at the previous part (or the head) —
 *   never by timestamp, so a part that happens to sort early cannot jump
 *   the queue. When several self-replies point at the same parent (a
 *   branch), the earliest by creation time continues the chain; the rest
 *   become units of their own rather than being dropped.
 * - A self-reply whose parent is absent from the input (the fetch window
 *   cut the chain, or the parent was excluded) becomes the head of its own
 *   unit: its text is the account's own and must not be lost.
 * - A reply marker without `inReplyToUserId`, or whose parent is in the
 *   set, is treated as a self-reply: transports that record reply targets
 *   at all record both fields together, so a lone status id is not
 *   evidence of a reply to someone else.
 *
 * Units come back in chronological order of their head post.
 */

import type { PublicationUnit, SourcePost } from "./types.js";

function byTimeThenId(a: SourcePost, b: SourcePost): number {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function assemble(posts: readonly SourcePost[], ownAuthorId: string): PublicationUnit[] {
    const byId = new Map<string, SourcePost>();
    for (const post of posts) {
        if (!byId.has(post.id)) byId.set(post.id, post);
    }

    const isReplyToOther = (post: SourcePost): boolean =>
        post.inReplyToStatusId !== undefined &&
        post.inReplyToUserId !== undefined &&
        post.inReplyToUserId !== ownAuthorId;
    const excluded = (post: SourcePost): boolean => post.isRetweet || isReplyToOther(post);
    /** A thread part: a self-reply whose parent record is in the input. */
    const isPart = (post: SourcePost): boolean =>
        !excluded(post) &&
        post.inReplyToStatusId !== undefined &&
        byId.has(post.inReplyToStatusId) &&
        !excluded(byId.get(post.inReplyToStatusId) as SourcePost);

    // Children keyed by the post they reply to, earliest first.
    const children = new Map<string, SourcePost[]>();
    for (const post of posts) {
        if (!isPart(post)) continue;
        const parentId = post.inReplyToStatusId as string;
        const list = children.get(parentId) ?? [];
        list.push(post);
        children.set(parentId, list);
    }
    for (const list of children.values()) list.sort(byTimeThenId);

    const claimed = new Set<string>();
    const units: PublicationUnit[] = [];
    const walk = (head: SourcePost): void => {
        const chain: SourcePost[] = [head];
        claimed.add(head.id);
        let last = head;
        for (;;) {
            const next = (children.get(last.id) ?? []).find((child) => !claimed.has(child.id));
            if (!next) break;
            // Chain linkage is by construction: `next` was keyed under
            // `last.id` because its inReplyToStatusId points at `last`.
            chain.push(next);
            claimed.add(next.id);
            last = next;
        }
        units.push({ head, parts: chain.slice(1), posts: chain });
    };

    const sorted = [...posts].sort(byTimeThenId);
    for (const post of sorted) {
        if (excluded(post) || isPart(post) || claimed.has(post.id)) continue;
        walk(post);
    }
    // Anything still unclaimed is a part whose chain never reached a head
    // (a branch sibling, or a chain headed by an excluded post). It heads
    // its own unit rather than vanishing.
    for (const post of sorted) {
        if (excluded(post) || claimed.has(post.id)) continue;
        walk(post);
    }

    units.sort((a, b) => byTimeThenId(a.head, b.head));
    return units;
}
