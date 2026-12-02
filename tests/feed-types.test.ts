import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BASE_FEEDS, circleIdOf, fromGroupPost, rankForYou } from "../src/lib/feed-types";
import { fedizenGet } from "../src/lib/fedizen.server";
import { forgetJoinedGroups, joinedGroups, membershipNet, net, popularInGroups } from "../src/lib/groups.server";
import type { FedizenPost } from "../src/lib/fedizen-feed";

const NOW = Date.parse("2026-11-15T16:00:00Z");
const post = (id: string, hoursAgo: number, extra: Partial<FedizenPost> = {}): FedizenPost => ({
  id, statusId: id, author: "A", handle: "@a@x.org", paragraphs: ["hi"], url: `https://x.org/p/${id}`, date: new Date(NOW - hoursAgo * 3600_000).toISOString(), ...extra,
});

describe("Feed kinds", () => {
  test("Following, For You, Articles, Local in that order; circles are circle:<id>", () => {
    expect(BASE_FEEDS.map(f => f.label)).toEqual(["Following", "For You", "Articles", "Local"]);
    expect(circleIdOf("circle:01ABC")).toBe("01ABC");
    expect(circleIdOf("local")).toBeNull();
  });
});

describe("For You ranking", () => {
  test("each post once, with every reason it's there", () => {
    const shared = post("1", 1);
    const out = rankForYou({ following: [shared], tags: [{ tag: "linux", posts: [shared] }], groups: [] }, NOW);
    expect(out).toHaveLength(1);
    expect(out[0].reasons).toEqual([{ kind: "following" }, { kind: "tag", tag: "linux" }]);
  });

  test("newer first, a group's most-discussed post rises, and stale posts sink", () => {
    const out = rankForYou({
      following: [post("old", 60), post("new", 1)],
      tags: [{ tag: "art", posts: [post("tag", 3)] }],
      groups: [{ ...post("hot", 20), group: "Makers" }, { ...post("cold", 20), group: "Makers" }],
    }, NOW);
    const order = out.map(p => p.id);
    expect(order[0]).toBe("new");
    expect(order.indexOf("hot")).toBeLessThan(order.indexOf("cold"));
    expect(order.at(-1)).toBe("old");
    expect(out.find(p => p.id === "hot")?.reasons).toEqual([{ kind: "group", group: "Makers" }]);
  });

  test("group posts become feed posts without a status id (they can't be saved from here)", () => {
    expect(fromGroupPost({ id: "9", paragraphs: ["x"], url: "https://fedizen.net/p/9", author: "B", handle: "@b", group: "G" })).toMatchObject({ id: "g-9", url: "https://fedizen.net/p/9" });
    expect(fromGroupPost({ id: "9", paragraphs: [], url: "u", author: "B", handle: "@b" }).statusId).toBeUndefined();
  });

  test("caps the feed", () => {
    const many = Array.from({ length: 60 }, (_, i) => post(String(i), i));
    expect(rankForYou({ following: many, tags: [], groups: [] }, NOW)).toHaveLength(40);
  });
});

describe("Feed reads are allowlisted", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });
  test("followed hashtags, a hashtag timeline (any script, percent-encoded) and a circle timeline", async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (url: string) => { seen.push(url); return new Response("[]", { headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch;
    expect((await fedizenGet("t", "/api/v1/followed_tags?limit=20")).status).toBe(200);
    expect((await fedizenGet("t", `/api/v1/timelines/tag/${encodeURIComponent("café")}?limit=10`)).status).toBe(200);
    expect((await fedizenGet("t", `/api/v1/timelines/tag/${encodeURIComponent("日".repeat(100))}?limit=10`)).status).toBe(200);
    expect((await fedizenGet("t", "/api/v1/timelines/list/01HABCDEF?limit=20")).status).toBe(200);
    globalThis.fetch = (async (url: string) => { seen.push(url); return new Response(JSON.stringify({ id: "01P", favourited: true, favourites_count: 3 }), { headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch;
    const one = await fedizenGet("t", "/api/v1/statuses/01P");
    expect(one.status).toBe(200);
    expect(one.data[0]).toMatchObject({ id: "01P", favourited: true, favourites_count: 3 });
    // A post's conversation is allowlisted (tests/fedizen-private-transport.test.ts); its edit history is not.
    await expect(fedizenGet("t", "/api/v1/statuses/01P/history")).rejects.toThrow("Unsupported Fedizen read path.");
    await expect(fedizenGet("t", "/api/v1/timelines/tag/a/b?limit=10")).rejects.toThrow("Unsupported Fedizen read path.");
    await expect(fedizenGet("t", "/api/v1/timelines/list/x?limit=40")).rejects.toThrow("Unsupported Fedizen read path.");
    // Fedizen's federated PUBLIC timeline is explicitly allowed at one
    // bounded page size for Spotlight. Everything else remains refused.
    globalThis.fetch = (async (url: string) => { seen.push(url); return new Response("[]", { headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch;
    expect((await fedizenGet("t", "/api/v1/timelines/public?limit=20")).status).toBe(200);
    await expect(fedizenGet("t", "/api/v1/timelines/public?limit=100")).rejects.toThrow("Unsupported Fedizen read path.");
    expect(seen).toHaveLength(6);
  });
});

describe("Popular in your groups", () => {
  // Synthetic "u" is intentionally not a Supabase UUID: bypass SQL only in
  // this isolated fixture, never in the production owner-batch implementation.
  beforeEach(() => { membershipNet.begin = async () => ({
    mayPublish: async () => true, mayWrite: async () => true,
  }); });
  afterEach(() => { net.fetch = undefined; membershipNet.token = undefined; membershipNet.get = undefined; membershipNet.begin = undefined; });
  test("asks Bonfire for the week's most-replied posts in exactly those groups", async () => {
    let body: { query: string; variables: { subjects: string[] } } | undefined;
    net.fetch = (async (_u: string, init?: RequestInit) => { body = JSON.parse(String(init?.body)); return new Response(JSON.stringify({ data: { feedActivities: { edges: [] } } })); }) as unknown as typeof fetch;
    expect(await popularInGroups(["g1", "g2"])).toEqual({ posts: [], complete: true });
    expect(body?.query).toContain("sortBy:REPLY_COUNT");
    expect(body?.query).toContain("sortOrder:DESC");
    expect(body?.query).toContain("timeLimit:7");
    expect(body?.variables.subjects).toEqual(["g1", "g2"]);
    expect(await popularInGroups([])).toEqual({ posts: [], complete: true });
    const sent: string[][] = [];
    net.fetch = (async (_u: string, init: RequestInit) => { const v = JSON.parse(String(init.body)).variables; sent.push(v.subjects); return sent.length === 2 ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ data: { feedActivities: { edges: [] } } })); }) as unknown as typeof fetch;
    const ids = Array.from({ length: 120 }, (_, i) => `g${i}`);
    expect(await popularInGroups(ids)).toEqual({ posts: [], complete: false });
    expect(sent.flat().sort()).toEqual([...ids].sort());
    expect(sent.every(b => b.length <= 50)).toBe(true);
  });

  test("a post boosted into two of your groups keeps both groups", async () => {
    const node = (id: string, group: string) => ({ id, date: "2026-11-15T12:00:00Z", canonicalUri: "https://x.org/p/1", verb: { verb: "Boost" },
      objectPostContent: { htmlBody: "<p>Repair night</p>" }, subject: { profile: { name: group } }, object: { id: "obj1", creator: { profile: { name: "Rosa" }, character: { username: "rosa" } } } });
    net.fetch = (async () => new Response(JSON.stringify({ data: { feedActivities: { edges: [{ node: node("a1", "Makers") }, { node: node("a2", "Readers") }] } } }))) as unknown as typeof fetch;
    const r = await popularInGroups(["g1", "g2"]);
    expect(r?.posts).toHaveLength(1);
    expect(r?.posts[0].groups).toEqual(["Makers", "Readers"]);
    const ranked = rankForYou({ following: [], tags: [], groups: r!.posts.flatMap(p => p.groups!.map(group => ({ ...fromGroupPost(p), group }))) }, NOW);
    expect(ranked[0].reasons).toEqual([{ kind: "group", group: "Makers" }, { kind: "group", group: "Readers" }]);
  });

  test("joined groups are the ones whose relationship says you follow (are a member of) them", async () => {
    net.fetch = (async () => new Response(JSON.stringify({ data: { categories: { pageInfo: { hasNextPage: false }, edges: [
      { id: "g1", name: "Makers", type: "group", profile: { name: "Makers" } },
      { id: "g2", name: "Readers", type: "group", profile: { name: "Readers" } },
    ] } } }))) as unknown as typeof fetch;
    membershipNet.token = async () => ({ access_token: "t", scope: "read write follow" });
    membershipNet.get = (async () => ({ status: 200, data: [{ id: "g1", following: true }, { id: "g2", following: false }] })) as never;
    forgetJoinedGroups();
    expect(await joinedGroups("u")).toEqual({ groups: [expect.objectContaining({ id: "g1" })], complete: true });
  });

  test("joined groups are found on every page of the directory, not just the first", async () => {
    const pages: Record<string, unknown> = {
      first: { pageInfo: { hasNextPage: true, endCursor: "g2" }, edges: [{ id: "g1", name: "A", type: "group" }, { id: "g2", name: "B", type: "group" }] },
      g2: { pageInfo: { hasNextPage: false }, edges: [{ id: "g3", name: "Makers", type: "group" }] },
    };
    net.fetch = (async (_u: string, init: RequestInit) => {
      const after = JSON.parse(String(init.body)).variables.after as string[] | null;
      return new Response(JSON.stringify({ data: { categories: pages[after?.[0] ?? "first"] } }));
    }) as unknown as typeof fetch;
    membershipNet.token = async () => ({ access_token: "t", scope: "read" });
    membershipNet.get = (async (_t: string, path: string) => ({ status: 200, data: [...path.matchAll(/id%5B%5D=(\w+)/g)].map(m => ({ id: m[1], following: m[1] === "g3" })) })) as never;
    forgetJoinedGroups();
    const r = await joinedGroups("u");
    expect(r?.groups.map(g => g.id)).toEqual(["g3"]);
    expect(r?.complete).toBe(true);
  });

  test("a membership check that fails marks the result incomplete", async () => {
    net.fetch = (async () => new Response(JSON.stringify({ data: { categories: { pageInfo: { hasNextPage: false }, edges: Array.from({ length: 50 }, (_, i) => ({ id: `g${i}`, name: `G${i}`, type: "group" })) } } }))) as unknown as typeof fetch;
    membershipNet.token = async () => ({ access_token: "t", scope: "read" });
    let calls = 0;
    membershipNet.get = (async () => (++calls === 1 ? { status: 200, data: [{ id: "g0", following: true }] } : { status: 503, data: null })) as never;
    forgetJoinedGroups();
    expect(await joinedGroups("u")).toEqual({ groups: [expect.objectContaining({ id: "g0" })], complete: false });
  });

  // Staging, 30 Nov 2026: partial walks weren't kept, so every load walked the whole directory again and its ~40
  // relationship reads took the minute the posts on screen needed (Reply/Boost/Like and reply parents went missing).
  const fiftyGroups = () => { net.fetch = (async () => new Response(JSON.stringify({ data: { categories: { pageInfo: { hasNextPage: false }, edges: Array.from({ length: 50 }, (_, i) => ({ id: `g${i}`, name: `G${i}`, type: "group" })) } } }))) as unknown as typeof fetch; };

  test("membership checks are background work, behind the posts on screen", async () => {
    fiftyGroups();
    membershipNet.token = async () => ({ access_token: "t", scope: "read" });
    const opts: unknown[] = [];
    membershipNet.get = (async (_t: string, _p: string, o: unknown) => { opts.push(o); return { status: 200, data: [] }; }) as never;
    forgetJoinedGroups();
    await joinedGroups("u");
    expect(opts.length).toBe(2);
    expect(opts.every(o => (o as { background?: boolean }).background === true)).toBe(true);
  });

  test("a cut-short walk is kept for a while, and keeps what the last walk found in the part it couldn't check", async () => {
    fiftyGroups();
    membershipNet.token = async () => ({ access_token: "t", scope: "read" });
    let calls = 0, fail = false;
    membershipNet.get = (async (_t: string, path: string) => {
      calls++;
      if (fail && path.includes("g45")) return { status: 429, data: [] };
      return { status: 200, data: [...path.matchAll(/id%5B%5D=(\w+)/g)].map(m => ({ id: m[1], following: m[1] === "g1" || m[1] === "g45" })) };
    }) as never;
    forgetJoinedGroups();
    expect((await joinedGroups("u"))?.groups.map(g => g.id)).toEqual(["g1", "g45"]);
    fail = true;
    const realNow = Date.now; Date.now = () => realNow() + 6 * 60_000;
    try {
      const before = calls;
      const partial = await joinedGroups("u");
      expect(partial?.groups.map(g => g.id)).toEqual(["g1", "g45"]);
      expect(partial?.complete).toBe(false);
      // Kept: the next load doesn't walk again.
      const after = calls;
      await joinedGroups("u");
      expect(calls).toBe(after);
      expect(after - before).toBe(2);
    } finally { Date.now = realNow; }
  });

  test("walks cut short carry on where the last one stopped, so a large directory is covered", async () => {
    // 200 groups = 5 batches; only 2 membership requests get through per walk.
    net.fetch = (async () => new Response(JSON.stringify({ data: { categories: { pageInfo: { hasNextPage: false }, edges: Array.from({ length: 200 }, (_, i) => ({ id: `g${i}`, name: `G${i}`, type: "group" })) } } }))) as unknown as typeof fetch;
    membershipNet.token = async () => ({ access_token: "t", scope: "read" });
    let allowed = 0;
    const firstIds: string[] = [];
    membershipNet.get = (async (_t: string, path: string) => {
      const ids = [...path.matchAll(/id%5B%5D=(\w+)/g)].map(m => m[1]!);
      if (allowed <= 0) return { status: 429, data: [] };
      allowed--; firstIds.push(ids[0]!);
      return { status: 200, data: ids.map(id => ({ id, following: id === "g190" })) };
    }) as never;
    forgetJoinedGroups();
    const realNow = Date.now; let shift = 0; Date.now = () => realNow() + shift;
    try {
      let r: Awaited<ReturnType<typeof joinedGroups>> = null;
      for (let walk = 0; walk < 3; walk++) { allowed = 2; shift += 3 * 60_000; r = await joinedGroups("u"); }
      // Each walk began where the last stopped: g0, g40 | g80, g120 | g160, then the oldest again.
      expect(firstIds.slice(0, 5)).toEqual(["g0", "g40", "g80", "g120", "g160"]);
      // The group in the last batch was found, though no single walk reached it.
      expect(r?.groups.map(g => g.id)).toEqual(["g190"]);
      expect(r?.complete).toBe(false);
    } finally { Date.now = realNow; }
  });

  test("when every check fails, the last answer is kept but said to be incomplete", async () => {
    fiftyGroups();
    membershipNet.token = async () => ({ access_token: "t", scope: "read" });
    let fail = false;
    membershipNet.get = (async (_t: string, path: string) => (fail ? { status: 503, data: [] } : { status: 200, data: [...path.matchAll(/id%5B%5D=(\w+)/g)].map(m => ({ id: m[1], following: m[1] === "g1" })) })) as never;
    forgetJoinedGroups();
    expect(await joinedGroups("u")).toEqual({ groups: [expect.objectContaining({ id: "g1" })], complete: true });
    fail = true;
    const realNow = Date.now; Date.now = () => realNow() + 6 * 60_000;
    try {
      expect(await joinedGroups("u")).toEqual({ groups: [expect.objectContaining({ id: "g1" })], complete: false });
    } finally { Date.now = realNow; }
    // Never checked at all: nothing to say.
    forgetJoinedGroups();
    expect(await joinedGroups("u")).toBeNull();
  });

  test("a cached joined list is denied immediately after consent withdrawal", async () => {
    net.fetch = (async () => new Response(JSON.stringify({ data: { categories: {
      pageInfo: { hasNextPage: false }, edges: [{ id: "g1", name: "Makers", type: "group" }],
    } } }))) as unknown as typeof fetch;
    membershipNet.token = async () => ({ access_token: "t-cache", scope: "read" });
    membershipNet.get = (async () => ({ status: 200, data: [{ id: "g1", following: true }] })) as never;
    forgetJoinedGroups();
    expect((await joinedGroups("u"))?.groups.map(g => g.id)).toEqual(["g1"]);
    membershipNet.begin = async () => null;
    expect(await joinedGroups("u")).toBeNull();
    // No cache resurrection after a denied witness.
    expect(await joinedGroups("u")).toBeNull();
  });

  test("same owner reconsent with a new generation cannot reuse old membership cache", async () => {
    net.fetch = (async () => new Response(JSON.stringify({ data: { categories: {
      pageInfo: { hasNextPage: false }, edges: [{ id: "g1", name: "Makers", type: "group" }],
    } } }))) as unknown as typeof fetch;
    let generation = "550e8400-e29b-41d4-a716-446655440000";
    let following = true, reads = 0;
    membershipNet.token = async () => ({ access_token: "t-cache", scope: "read", cache_generation: generation });
    membershipNet.get = (async () => { reads++; return { status: 200, data: [{ id: "g1", following }] }; }) as never;
    forgetJoinedGroups();
    expect((await joinedGroups("u"))?.groups.map(g => g.id)).toEqual(["g1"]);
    expect(reads).toBe(1);
    following = false;
    generation = "550e8400-e29b-41d4-a716-446655440001";
    expect((await joinedGroups("u"))?.groups).toEqual([]);
    expect(reads).toBe(2);
  });

  test("retired joined-group flight cannot erase or publish into newer consent", async () => {
    net.fetch = (async () => new Response(JSON.stringify({data:{categories:{
      pageInfo:{hasNextPage:false},edges:[{id:"g1",name:"Makers",type:"group"}],
    }}}))) as unknown as typeof fetch;
    let generation = "550e8400-e29b-41d4-a716-446655440000", token = "old";
    let oldReads=0, newReads=0, tokenReads=0;
    let oldStarted!: () => void, newStarted!: () => void, releaseOld!: () => void, releaseNew!: () => void;
    const oldStart = new Promise<void>(r => { oldStarted=r; });
    const newStart = new Promise<void>(r => { newStarted=r; });
    const oldGate = new Promise<void>(r => { releaseOld=r; });
    const newGate = new Promise<void>(r => { releaseNew=r; });
    membershipNet.token = async () => { tokenReads++; return {access_token:token,scope:"read",cache_generation:generation}; };
    membershipNet.begin = async (_u, conn) => {
      const g=conn.cache_generation;
      return {mayPublish:async()=>g===generation,mayWrite:async()=>g===generation};
    };
    membershipNet.get = (async (t:string) => {
      if(t==="old"){oldReads++;oldStarted();await oldGate;return {status:200,data:[{id:"g1",following:true}]};}
      newReads++;newStarted();await newGate;return {status:200,data:[{id:"g1",following:false}]};
    }) as never;
    forgetJoinedGroups();
    const old=joinedGroups("u");
    try {
      await oldStart;
      generation="550e8400-e29b-41d4-a716-446655440001"; token="new";
      const fresh=joinedGroups("u");
      await newStart;
      releaseOld();
      expect(await old).toBeNull();
      const shared=joinedGroups("u");
      releaseNew();
      expect(await fresh).toEqual({groups:[],complete:true});
      expect(await shared).toEqual({groups:[],complete:true});
      expect(oldReads).toBe(1);
      expect(newReads).toBe(1);
      expect(tokenReads).toBe(3);
    } finally { releaseOld();releaseNew(); }
  });

  test("explicit same-grant invalidation isolates the detached flight", async () => {
    net.fetch = (async () => new Response(JSON.stringify({data:{categories:{
      pageInfo:{hasNextPage:false},edges:[{id:"g1",name:"Makers",type:"group"}],
    }}}))) as unknown as typeof fetch;
    membershipNet.token=async()=>({access_token:"same",scope:"read"});
    let started!:()=>void, release!:()=>void, reads=0;
    const start=new Promise<void>(r=>{started=r;});
    const gate=new Promise<void>(r=>{release=r;});
    membershipNet.get=(async()=>{
      if(++reads===1){started();await gate;return {status:200,data:[{id:"g1",following:true}]};}
      return {status:200,data:[{id:"g1",following:false}]};
    }) as never;
    forgetJoinedGroups();
    const old=joinedGroups("u");
    try {
      await start;
      forgetJoinedGroups("u");
      expect(await joinedGroups("u")).toEqual({groups:[],complete:true});
      release();
      expect(await old).toBeNull();
      expect(await joinedGroups("u")).toEqual({groups:[],complete:true});
      expect(reads).toBe(2);
    } finally { release(); }
  });

  test("two loads at once share one walk", async () => {
    fiftyGroups();
    membershipNet.token = async () => ({ access_token: "t", scope: "read" });
    let calls = 0;
    membershipNet.get = (async () => { calls++; await new Promise(r => setTimeout(r, 10)); return { status: 200, data: [] }; }) as never;
    forgetJoinedGroups();
    await Promise.all([joinedGroups("u"), joinedGroups("u"), joinedGroups("u")]);
    expect(calls).toBe(2);
  });
});

describe("For You dedupe", () => {
  test("a group boost and the home timeline with different URLs for the same status are one card", () => {
    const home = post("01S", 1, { url: "https://fedizen.net/post/01S" });
    const group = { ...post("01S", 1, { url: "https://fedizen.net/post/activity-9" }), id: "g-activity-9", group: "Makers" };
    const out = rankForYou({ following: [home], tags: [], groups: [group] }, NOW);
    expect(out).toHaveLength(1);
    expect(out[0].reasons).toEqual([{ kind: "following" }, { kind: "group", group: "Makers" }]);
  });
});

describe('For You identity boundaries', () => {
  test('distinct posts with the same missing-URL fallback are never collapsed', () => {
    const a = post('one', 1, { url: 'https://fedizen.net/' });
    const b = post('two', 2, { url: 'https://fedizen.net/' });
    expect(rankForYou({ following: [a, b], tags: [], groups: [] }, NOW).map(p => p.id))
      .toEqual(['one', 'two']);
  });
  test('two posts sharing the same external permalink but different status IDs stay distinct', () => {
    const url = 'https://news.example.org/shared-article';
    const a = post('one', 1, { url, handle: '@alice@fedizen.net' });
    const b = post('two', 2, { url, handle: '@alice@fedizen.net' });
    expect(rankForYou({ following: [a, b], tags: [], groups: [] }, NOW)).toHaveLength(2);
  });
  test('two posts by the SAME author sharing a link stay distinct even if one lacks a provider status ID', () => {
    const url = 'https://news.example.org/story';
    const withId = post('one', 1, { url, handle: '@author@fedizen.net' });
    const withoutId = post('two', 2, { url, statusId: undefined, handle: '@author@fedizen.net' });
    const out = rankForYou({ following: [withId, withoutId], tags: [], groups: [] }, NOW);
    expect(out.map(p => p.id)).toEqual(['one', 'two']);
  });
  test('exact feed activity IDs with no canonical status still merge reasons', () => {
    const one = post('same-activity', 1, { statusId: undefined, uri: undefined });
    const two = { ...one };
    const result = rankForYou({ following: [one], tags: [{ tag: 'news', posts: [two] }], groups: [] }, NOW);
    expect(result).toHaveLength(1);
    expect(result[0].reasons).toEqual([{ kind: 'following' }, { kind: 'tag', tag: 'news' }]);
  });
  test('one canonical ActivityPub object across two source IDs merges reasons', () => {
    const uri = 'https://lemmy.world/post/4321';
    const a = post('one', 1, { uri, url: 'https://fedizen.net/post/one' });
    const b = post('two', 1, { uri, url: 'https://lemmy.world/post/4321' });
    const ranked = rankForYou({ following: [a], tags: [{ tag: 'lemmy', posts: [b] }], groups: [] }, NOW);
    expect(ranked).toHaveLength(1);
    expect(ranked[0].reasons).toEqual([{ kind: 'following' }, { kind: 'tag', tag: 'lemmy' }]);
  });
});

describe("Popular in your groups chips", () => {
  test("a group reason carries the joined group's id and avatar", () => {
    const g = { ...post("01G", 1), id: "g-a1", group: "Makers", groupId: "01MAKERS", groupAvatar: "https://fedizen.net/m.png" };
    const [out] = rankForYou({ following: [], tags: [], groups: [g] }, NOW);
    expect(out.reasons).toEqual([{ kind: "group", group: "Makers", groupId: "01MAKERS", avatar: "https://fedizen.net/m.png" }]);
    expect((out as Record<string, unknown>).groupId).toBeUndefined();
  });
});

// Fedizen's limit is 60 requests a minute for all of Atlas: walking ~400 groups' relationships took 10+ of them per
// person. Members follow their groups, so the following list (read anyway for Voices to know) answers it.
describe("Joined groups from the following list", () => {
  const threeGroups = () => { net.fetch = (async () => new Response(JSON.stringify({ data: { categories: { pageInfo: { hasNextPage: false }, edges: ["g1", "g2", "g3"].map(id => ({ id, name: id, type: "group" })) } } }))) as unknown as typeof fetch; };
  let relationshipReads = 0;
  const relationships = (joined: string[]) => {
    membershipNet.get = (async (_t: string, path: string) => { relationshipReads++; return { status: 200, data: [...path.matchAll(/id%5B%5D=(\w+)/g)].map(m => ({ id: m[1], following: joined.includes(m[1]!) })) }; }) as never;
  };
  const lists: Record<string, { ids: string[]; complete: boolean }> = {};
  // The owner's grant stands (#380): each read is fenced by a preflight and a postflight.
  let granted = true;
  beforeEach(() => { granted = true; membershipNet.begin = async () => ({ mayPublish: async () => granted }) as never; });
  afterEach(() => { membershipNet.following = undefined; membershipNet.begin = undefined; membershipNet.token = undefined; membershipNet.get = undefined; forgetJoinedGroups(); });

  test("once a list holds a group, a complete list is the answer, with one spot check", async () => {
    threeGroups(); forgetJoinedGroups(); relationshipReads = 0;
    membershipNet.token = async () => ({ access_token: "t", scope: "read", account_handle: "@me@fedizen.net" });
    membershipNet.following = async userId => lists[userId]!;
    relationships(["g2"]);
    lists.u = { ids: ["g2", "person1"], complete: true };
    expect(await joinedGroups("u")).toEqual({ groups: [expect.objectContaining({ id: "g2" })], complete: true });
    // Someone in no groups is answered the same way.
    relationships([]);
    lists.v = { ids: ["person9"], complete: true };
    expect(await joinedGroups("v")).toEqual({ groups: [], complete: true });
    // Only one spot-check request per person (40 unlisted groups), not the whole directory.
    expect(relationshipReads).toBe(2);
  });

  test("the spot check catches a joined group a trusted list left out, and stops trusting lists", async () => {
    threeGroups(); forgetJoinedGroups(); relationshipReads = 0;
    membershipNet.token = async () => ({ access_token: "t", scope: "read", account_handle: "@me@fedizen.net" });
    membershipNet.following = async userId => lists[userId]!;
    relationships(["g2"]);
    lists.u = { ids: ["g2"], complete: true };
    await joinedGroups("u"); // proves lists hold groups
    // w's list holds a channel (g1) but w also joined g3, which the list leaves out.
    lists.w = { ids: ["g1"], complete: true };
    relationships(["g1", "g3"]);
    expect((await joinedGroups("w"))?.groups.map(g => g.id)).toEqual(["g1", "g3"]);
    // Lists are no longer trusted: the next person is walked in full.
    lists.x = { ids: [], complete: true };
    const before = relationshipReads;
    relationships(["g2"]);
    expect((await joinedGroups("x"))?.groups.map(g => g.id)).toEqual(["g2"]);
    expect(relationshipReads).toBeGreaterThan(before);
  });

  test("an incomplete list adds what it holds; relationships check the rest", async () => {
    threeGroups(); forgetJoinedGroups(); relationshipReads = 0;
    membershipNet.token = async () => ({ access_token: "t", scope: "read", account_handle: "@me@fedizen.net" });
    membershipNet.following = async () => ({ ids: ["g3"], complete: false });
    relationships(["g1", "g3"]);
    const r = await joinedGroups("u");
    expect(r?.groups.map(g => g.id)).toEqual(["g1", "g3"]);
    expect(r?.complete).toBe(true);
    expect(relationshipReads).toBe(1);
  });

  test("a joined group missing from a complete list: lists aren't trusted for the rest of the run", async () => {
    threeGroups(); forgetJoinedGroups(); relationshipReads = 0;
    membershipNet.token = async () => ({ access_token: "t", scope: "read", account_handle: "@me@fedizen.net" });
    membershipNet.following = async userId => lists[userId]!;
    // Nothing in u's list proves anything; the walk finds g1 joined but not listed.
    lists.u = { ids: [], complete: true };
    relationships(["g1"]);
    expect((await joinedGroups("u"))?.groups.map(g => g.id)).toEqual(["g1"]);
    // v's list holds g2, but lists are known not to hold every group: v is walked too.
    lists.v = { ids: ["g2"], complete: true };
    const before = relationshipReads;
    relationships(["g2", "g3"]);
    expect((await joinedGroups("v"))?.groups.map(g => g.id)).toEqual(["g2", "g3"]);
    expect(relationshipReads).toBeGreaterThan(before);
  });

  test("the list is read as background work, like the relationship checks", async () => {
    threeGroups(); forgetJoinedGroups();
    membershipNet.token = async () => ({ access_token: "t", scope: "read", account_handle: "@me@fedizen.net" });
    const asked: unknown[] = [];
    membershipNet.following = async (_u, _t, _h, opts) => { asked.push(opts); return { ids: ["g1"], complete: true }; };
    relationships(["g1"]);
    await joinedGroups("u");
    expect(asked).toEqual([{ background: true }]);
    // fedibuzz-follows.server.ts: the lookup and every page go in the background share; a background read cut short
    // isn't kept for Voices to know, which reads the list whole.
    const src = await Bun.file(new URL("../src/lib/fedibuzz-follows.server.ts", import.meta.url)).text();
    expect(src).toContain("await myId(token, handle!, !!opts.background)");
    expect(src).toContain("`&max_id=${cursor}` : ''}`, bg)");
    expect(src).toContain("if (opts.background && !complete) return value;");
  });

  test("a list read across a withdrawn grant is dropped, never used", async () => {
    threeGroups(); forgetJoinedGroups(); relationshipReads = 0;
    membershipNet.token = async () => ({ access_token: "t", scope: "read", account_handle: "@me@fedizen.net" });
    membershipNet.following = async () => { granted = false; return { ids: ["g1"], complete: true }; };
    relationships(["g2"]);
    expect(await joinedGroups("u")).toBeNull();
  });

  test("without a handle (or a list) the walk works as before", async () => {
    threeGroups(); forgetJoinedGroups(); relationshipReads = 0;
    membershipNet.token = async () => ({ access_token: "t", scope: "read" });
    membershipNet.following = async () => { throw new Error("not asked"); };
    relationships(["g1"]);
    expect((await joinedGroups("u"))?.groups.map(g => g.id)).toEqual(["g1"]);
    expect(relationshipReads).toBe(1);
  });
});
