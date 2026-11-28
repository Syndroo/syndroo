#!/usr/bin/env python3
"""One-off generator for `golden.json`, the collect domain's golden fixture.

Extracts everything the S2 golden test needs from the real import workspace
(`~/workspace/x-import-2026-11-12-26/`, the 2026-11-12 → 2026-11-26
grant-dai.com import that is live as files 31–77):

- normalized `SourcePost` records: the 47 parent posts from `parents.json`
  plus their 25 self-reply thread parts from `threads-transcribed.json`,
  with reply chains rebuilt (part 1 replies to the head, part k to part
  k−1) and timestamps from `selfreplies-search.json`;
- the editorial metadata map (slug, bilingual titles, tags, English head
  text, English thread parts) imported verbatim from `generate.py`'s
  META / EN / THREAD_EN tables — the same tables that produced the live
  files, so the golden test compares the TypeScript domain against the
  Python original rather than against a retyped copy;
- the expected file number per head post (31 + chronological index).

It also refreshes the vendored expected bytes under `expected/` (the
`staging3/` tree and the `assets/tweets/` listing) that the golden test
compares against, so the test suite runs on any machine; this script is
the only part of the fixture pipeline that needs the import workspace.

Judgements and gaps, recorded rather than smoothed over:

- The account id (`460355240`) and username come from `fx-full.json`'s
  author records, the only place the collection retained them.
- Post 68's head text carries the one manual correction the original
  import applied (generate.py: "我感觉z自己" → "我感觉自己"). The source
  record keeps the raw text; the corrected text is supplied as the
  editorial map's `zhText` override, mirroring how an agent would supply
  the fix as editorial input.
- Post 62's single media item is an animated GIF (FxTwitter type "gif",
  a tweet_video mp4); the plan it produces is the mp4 plus its poster.
- Thread part media: only post 63's part carries an image
  (`generate2.py`'s THREAD_MEDIA_AFTER is the sole record). The original
  remote URL of that image was not retained anywhere in the workspace, so
  its `remoteUrl` is synthesized; only its kind and archive-file extension
  influence the plan, and the generator cross-checks the derived target
  names against the real `assets/tweets/` listing.
- Media ids are synthesized deterministically (`7<index><k>`), as in
  provider-x's equivalence fixture; the collection never retained the
  numeric ids, and no output byte depends on them.

Run from anywhere:  python3 generate-golden-fixture.py
"""

import json
import os
import shutil
import sys
from datetime import datetime, timedelta, timezone

BASE = os.path.expanduser("~/workspace/x-import-2026-11-12-26")
sys.path.insert(0, BASE)
import generate as G  # noqa: E402  (META, EN, THREAD_EN tables)
import generate2 as G2  # noqa: E402  (MEDIA, THREAD_MEDIA_AFTER tables)

TOKYO = timezone(timedelta(hours=9))
VOCABULARY = {"ai", "agents", "engineering", "society", "games"}


def tokyo_iso_from_ts(ts):
    return datetime.fromtimestamp(ts, tz=TOKYO).strftime("%Y-%m-%dT%H:%M:%S+09:00")


def tokyo_iso_from_utc(text):
    instant = datetime.fromisoformat(text.replace("Z", "+00:00"))
    return instant.astimezone(TOKYO).strftime("%Y-%m-%dT%H:%M:%S+09:00")


def ext_of(url):
    path = url.split("?", 1)[0]
    return path.rsplit(".", 1)[1].lower()


def main():
    parents = json.load(open(f"{BASE}/parents.json"))
    threads = json.load(open(f"{BASE}/threads-transcribed.json"))["threads"]
    search = {e["id"]: e for e in json.load(open(f"{BASE}/selfreplies-search.json"))}
    fx = json.load(open(f"{BASE}/fx-full.json"))

    author_ids = {v["author"]["id"] for v in fx.values()}
    usernames = {v["author"]["screen_name"] for v in fx.values()}
    assert len(author_ids) == 1 and len(usernames) == 1
    account_id = author_ids.pop()
    username = usernames.pop()

    assert len(parents) == 47
    assert [p["ts"] for p in parents] == sorted(p["ts"] for p in parents)

    parts_by_parent = {}
    for t in threads:
        parts_by_parent.setdefault(t["parent"], []).append(t)

    posts = []
    editorial = {}
    numbers = {}
    media_targets = []  # all derived target file names, for cross-checks
    head_targets = {}  # num -> head-only target names, checked against G2.MEDIA

    for i, p in enumerate(parents):
        num = 31 + i
        slug, title_zh, title_en, tags = G.META[num]
        assert set(tags) <= VOCABULARY, (num, tags)
        numbers[p["id"]] = num

        media = []
        for k, url in enumerate(p["media"]):
            media_id = f"7{i:04d}{k}"
            kind = "animated_gif" if "video.twimg.com" in url else "photo"
            media.append(
                {
                    "kind": kind,
                    "mediaId": media_id,
                    "remoteUrl": url,
                    "archiveFile": f"{p['id']}-{media_id}.{ext_of(url)}",
                }
            )
            media_targets.append(f"{num:02d}-{k + 1}.{ext_of(url)}")
            head_targets.setdefault(num, []).append(f"{num:02d}-{k + 1}.{ext_of(url)}")
            if kind != "photo":
                media_targets.append(f"{num:02d}-{k + 1}.jpg")  # poster
                head_targets[num].append(f"{num:02d}-{k + 1}.jpg")

        head = {
            "id": p["id"],
            "authorId": account_id,
            "createdAt": tokyo_iso_from_ts(p["ts"]),
            "fullText": p["text"],
            "isRetweet": False,
            "isQuoteStatus": bool(p["quote"]),
            "media": media,
        }
        if p["quote"]:
            head["quotedStatusId"] = p["quote"]["id"]
            head["quotedUrl"] = p["quote"]["url"]
        posts.append(head)

        meta = {
            "slug": slug,
            "titleZh": title_zh,
            "titleEn": title_en,
            "tags": tags,
            "enText": G.EN[num],
        }
        if num == 68:
            corrected = p["text"].replace("我感觉z自己其实是在", "我感觉自己其实是在")
            assert corrected != p["text"], "post 68 correction no longer applies"
            meta["zhText"] = corrected
        if num in G.THREAD_EN:
            meta["threadEn"] = G.THREAD_EN[num]
        editorial[p["id"]] = meta

        # Thread parts, chained in file order (chronological, as collected).
        # Media numbering runs across the whole unit in post order.
        previous_id = p["id"]
        unit_media_count = len(p["media"])
        for j, t in enumerate(parts_by_parent.get(p["id"], [])):
            part_media = []
            for m, fname in enumerate(G2.THREAD_MEDIA_AFTER.get(num, {}).get(j, [])):
                media_id = f"7{9000 + num}{m}"
                part_media.append(
                    {
                        "kind": "photo",
                        "mediaId": media_id,
                        # Synthesized: the original remote URL was not retained.
                        "remoteUrl": f"https://pbs.twimg.com/media/synthesized-{t['id']}-{m}.{ext_of(fname)}",
                        "archiveFile": f"{t['id']}-{media_id}.{ext_of(fname)}",
                    }
                )
                unit_media_count += 1
                media_targets.append(f"{num:02d}-{unit_media_count}.{ext_of(fname)}")
            posts.append(
                {
                    "id": t["id"],
                    "authorId": account_id,
                    "createdAt": tokyo_iso_from_utc(search[t["id"]]["time"]),
                    "fullText": t["text"],
                    "inReplyToStatusId": previous_id,
                    "inReplyToUserId": account_id,
                    "isRetweet": False,
                    "isQuoteStatus": False,
                    "media": part_media,
                }
            )
            previous_id = t["id"]

    # Cross-checks against generate2.py's media tables and the real assets.
    # (Post 62 is absent from G2.MEDIA: generate2 special-cases its poster.)
    for num, files in G2.MEDIA.items():
        assert sorted(head_targets.get(num, [])) == sorted(files), (
            num,
            head_targets.get(num),
            files,
        )
    real_assets = sorted(os.listdir(f"{BASE}/assets/tweets"))
    assert sorted(media_targets) == real_assets, (
        sorted(set(media_targets) ^ set(real_assets))
    )
    assert len(posts) == 72, len(posts)

    fixture = {
        "accountId": account_id,
        "username": username,
        "posts": posts,
        "editorial": editorial,
        "numbers": numbers,
    }
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "golden.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(fixture, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"wrote {len(posts)} posts, {len(editorial)} editorial entries to {out}")

    # Refresh the vendored expected bytes the golden test reads, so the
    # suite never depends on this workspace existing on the test machine.
    expected_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "expected")
    for lang in ("zh", "en"):
        dest = os.path.join(expected_dir, lang)
        os.makedirs(dest, exist_ok=True)
        for name in os.listdir(dest):
            os.remove(os.path.join(dest, name))
        for name in sorted(os.listdir(f"{BASE}/staging3/{lang}")):
            shutil.copyfile(f"{BASE}/staging3/{lang}/{name}", os.path.join(dest, name))
    with open(os.path.join(expected_dir, "assets-tweets.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(real_assets) + "\n")
    print(f"refreshed vendored expected bytes under {expected_dir}")


if __name__ == "__main__":
    main()
