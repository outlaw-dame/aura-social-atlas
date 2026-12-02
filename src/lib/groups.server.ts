import { FEDIZEN_USER_AGENT, transportDetail } from './fedizen-http';
/**
 * Groups — public reads from Fedizen's Bonfire GraphQL API (v1.1.0-rc.1). No sign-in: Bonfire applies each
 * group's boundaries for an anonymous reader, so hidden groups and members-only posts are never returned.
 * Membership (join, leave, follow, and whether you're in) goes through the person's own Fedizen connection:
 * Bonfire's `/api/v1-bonfire/groups/:id/join|leave` and, for announcement channels, Mastodon follow/unfollow.
 */
import { FEDIZEN } from './fedizen-feed';
import { fromBonfirePosts, type BonfireActivityNode } from './spotlight';
import { groupFromBonfire, groupsFromBonfire, membershipFrom, problemFromStatus, type Group, type GroupAction, type GroupPost, type Membership, type MembershipProblem } from './groups';
import { hasScope } from './fedizen-feed';
import { beginOwnerReadBatch, type OwnerConnection, type OwnerReadBatch } from './fedizen-owner-batch-witness.server';
import { ownerWriteGuard } from './owner-write-guard.server';
import { accountKey } from './fedizen-rate-limit';

const GRAPHQL = `${FEDIZEN}/api/graphql`;
const GROUP_FIELDS = 'id name summary type membersCount isDisabled parentCategoryId boundaries{key slug} character{username canonicalUri} profile{name summary icon image}';
// Measured on fedizen.net (rc.1, 817 categories): `boundaries` and `membersCount` are the slow fields (~1 s and ~0.5 s per
// 100), so the topic lookup skips them. Bonfire caps `limit` at 100 (more is a 500), so the directory pages by cursor.
const TOPIC_FIELDS = 'id name summary type isDisabled parentCategoryId character{username canonicalUri} profile{name icon}';
const PAGE = 100;
const MAX_PAGES = 30;
// Activity subjects can be a User or a Category (a group boosting a post into its feed, FEP-1b12).
const ACTOR = '... on User{character{username canonicalUri} profile{name icon}} ... on Category{character{username canonicalUri} profile{name icon}}';
const FEED = `query($subjects:[String]){feedActivities(first:20,filter:{feedName:"known_groups",subjects:$subjects}){edges{node{id date canonicalUri verb{verb} objectPostContent{name summary htmlBody} subject{${ACTOR}} media{url mediaType} object{... on Post{id creator{${ACTOR}}}}}}}}`;

export const net: { fetch?: typeof fetch } = {};

type GqlResult<T> = { data?: T; errors?: { message?: string }[] };
async function gqlRaw<T>(query: string, variables: Record<string, unknown> = {}): Promise<GqlResult<T> | null> {
  try {
    const res = await (net.fetch ?? fetch)(GRAPHQL, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
      body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) { console.error(`Fedizen groups request failed [${res.status}]`); return null; }
    return await res.json() as GqlResult<T>;
  } catch (e) { console.error('Fedizen groups fetch error', { kind: transportDetail(e) }); return null; }
}

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T | null> {
  try {
    const res = await (net.fetch ?? fetch)(GRAPHQL, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': FEDIZEN_USER_AGENT },
      body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) { console.error(`Fedizen groups request failed [${res.status}]`); return null; }
    const json = await res.json() as { data?: T; errors?: unknown };
    if (json.errors || !json.data) { console.error('Fedizen groups GraphQL error', { kind: 'graphql' }); return null; }
    return json.data;
  } catch (e) { console.error('Fedizen groups fetch error', { kind: transportDetail(e) }); return null; }
}

/** Posts reach a group through the group's boost, so the booster is the group, not a person who boosted. */
/** Bonfire's REST API knows a post by its object id (the same ULID), so group posts can be liked, boosted,
 *  saved and replied to like any other. */
const groupPosts = (nodes: BonfireActivityNode[]): GroupPost[] => {
  const objectOf = new Map(nodes.map(n => [n.id, n.object?.id ?? n.id]));
  return fromBonfirePosts(nodes).map(({ boostedBy, ...p }) => {
    const objectId = objectOf.get(p.id);
    return { ...p, group: boostedBy, ...(objectId && /^[A-Za-z0-9_-]{1,64}$/.test(objectId) ? { objectId } : {}) };
  });
};

/** Group posts that keep every group a post was boosted into: the shared mapping shows each post once, under its
 *  first booster, so the others are gathered here first. */
function withEveryGroup(nodes: BonfireActivityNode[]): GroupPost[] {
  const groupsOf = new Map<string, string[]>(), keyOfFirst = new Map<string, string>();
  for (const raw of nodes) {
    const key = raw.object?.id ?? raw.id;
    if (!groupsOf.has(key)) { groupsOf.set(key, []); keyOfFirst.set(raw.id, key); }
    const boost = raw.verb?.verb === 'Boost' || raw.verb?.verb === 'Announce';
    const name = boost ? (raw.subject?.profile?.name || raw.subject?.character?.username) : undefined;
    const list = groupsOf.get(key)!;
    if (name && !list.includes(name)) list.push(name);
  }
  return groupPosts(nodes).map(p => {
    const all = groupsOf.get(keyOfFirst.get(p.id) ?? '') ?? [];
    return all.length ? { ...p, groups: all } : p;
  });
}

type Page = { categories?: { pageInfo?: { endCursor?: string | null; hasNextPage?: boolean }; edges?: unknown[] } };
const PAGE_QUERY = (fields: string) => `query($after:[Cursor!]){categories(limit:${PAGE},after:$after){pageInfo{endCursor hasNextPage} edges{${fields}}}}`;
const cursorOk = (c: unknown): c is string => typeof c === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(c);

/** One page of the groups Fedizen knows (its own and those mirrored from other servers), newest first. */
export async function listGroups(after?: string): Promise<{ groups: Group[]; next: string | null } | null> {
  const d = await gql<Page>(PAGE_QUERY(GROUP_FIELDS), { after: after ? [after] : null });
  if (!d?.categories) return null;
  const info = d.categories.pageInfo;
  return { groups: groupsFromBonfire(d.categories.edges), next: info?.hasNextPage && cursorOk(info.endCursor) ? info.endCursor : null };
}

/** A group's topics: every category whose parent it is, read with the fast fields only. */
async function topicsOf(id: string): Promise<Group[]> {
  const out: Group[] = [];
  let after: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const d: Page | null = await gql<Page>(PAGE_QUERY(TOPIC_FIELDS), { after: after ? [after] : null });
    if (!d?.categories) break;
    out.push(...groupsFromBonfire(d.categories.edges).filter(g => g.parentId === id));
    const info: { endCursor?: string | null; hasNextPage?: boolean } | undefined = d.categories.pageInfo;
    after = info?.hasNextPage && cursorOk(info.endCursor) ? info.endCursor : null;
    if (!after) break;
  }
  return out;
}

/** One group, its topics, and its latest posts (with `postsError` when only the posts couldn't be read); 'not-found' when Fedizen has no such group you can see, null when Fedizen can't be read. */
export async function getGroup(id: string): Promise<{ group: Group; topics: Group[]; posts: GroupPost[]; postsError?: 'unavailable' } | 'not-found' | null> {
  const [one, topics, feed] = await Promise.all([
    gqlRaw<{ category?: unknown }>(`query($id:ID){category(categoryId:$id){${GROUP_FIELDS}}}`, { id }),
    topicsOf(id),
    gql<{ feedActivities?: { edges?: { node: BonfireActivityNode }[] } }>(FEED, { subjects: [id] }),
  ]);
  if (!one) return null;
  // Bonfire answers an unknown (or hidden) id with an error " Not Found." and a null category.
  if (one.errors?.some(e => /not found/i.test(e.message ?? ''))) return 'not-found';
  if (one.errors || !one.data) return null;
  const group = groupFromBonfire(one.data.category);
  if (!group) return 'not-found';
  return {
    group,
    topics,
    posts: groupPosts((feed?.feedActivities?.edges ?? []).map(e => e.node)),
    // A failed feed read is not an empty group: say so, so the page can offer a retry.
    ...(feed?.feedActivities ? {} : { postsError: 'unavailable' as const }),
  };
}

// Bonfire's "Top discussions" preset (bonfire_social runtime_config, :trending_discussions) is the most-replied
// activities of the last day; For You asks the same of the groups you're in, over a week so quiet groups count too.
const POPULAR = `query($subjects:[String]){feedActivities(first:20,filter:{feedName:"known_groups",subjects:$subjects,sortBy:REPLY_COUNT,sortOrder:DESC,timeLimit:7}){edges{node{id date canonicalUri verb{verb} objectPostContent{name summary htmlBody} subject{${ACTOR}} media{url mediaType} object{... on Post{id creator{${ACTOR}}}}}}}}`;

/**
 * The most-discussed posts of the past week in these groups, most replies first. Groups are asked about 50 at a time
 * (four queries at once); each batch's posts come back in reply order and are interleaved, so every batch's top post
 * ranks above any batch's second. `complete` is false when a batch couldn't be read; null when none could.
 */
export async function popularInGroups(ids: string[]): Promise<{ posts: GroupPost[]; complete: boolean } | null> {
  if (!ids.length) return { posts: [], complete: true };
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50));
  const lists: GroupPost[][] = [];
  let failed = 0;
  for (let i = 0; i < batches.length; i += 4) {
    const results = await Promise.all(batches.slice(i, i + 4).map(b =>
      gql<{ feedActivities?: { edges?: { node: BonfireActivityNode }[] } }>(POPULAR, { subjects: b }).catch(() => null)));
    for (const d of results) {
      if (!d?.feedActivities) { failed++; continue; }
      lists.push(withEveryGroup((d.feedActivities.edges ?? []).map(e => e.node)));
    }
  }
  if (failed === batches.length) return null;
  // Interleave, and when one post reached groups in different batches keep it once with all of them.
  const posts: GroupPost[] = [];
  const byUrl = new Map<string, GroupPost>();
  for (let k = 0; lists.some(l => k < l.length); k++) for (const l of lists) {
    if (k >= l.length) continue;
    const p = l[k], had = byUrl.get(p.url);
    if (had) { had.groups = [...new Set([...(had.groups ?? []), ...(p.groups ?? [])])]; continue; }
    byUrl.set(p.url, p); posts.push(p);
  }
  return { posts, complete: !failed };
}

/* Every group in the directory (public, the same for everyone), read page by page and kept briefly. */
let directory: { at: number; groups: Group[]; complete: boolean } | null = null;
const DIRECTORY_TTL = 10 * 60_000;
async function allGroups(): Promise<{ groups: Group[]; complete: boolean } | null> {
  if (directory && Date.now() - directory.at < DIRECTORY_TTL) return directory;
  const groups: Group[] = [];
  let after: string | undefined;
  let complete = false;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await listGroups(after);
    if (!page) { if (!i) return null; break; }
    groups.push(...page.groups.filter(g => g.type === 'group'));
    if (!page.next) { complete = true; break; }
    after = page.next;
  }
  directory = { at: Date.now(), groups, complete };
  return directory;
}

/* A person's memberships, kept so each For You load doesn't re-check the whole directory. A partial answer is kept
   too, for less time: not keeping it meant every load walked the directory again, and on a busy minute each walk was
   cut short again (fedizen-instance-budget.ts), so it never finished and took the posts' share of the minute. */
type JoinedValue = { groups: Group[]; complete: boolean };
type JoinedState = {
  grantId: string;
  cached?: { at: number; ttl: number; value: JoinedValue };
  walking?: Promise<JoinedValue | null>;
  known: Map<string, { member: boolean; at: number }>;
};
// One bounded owner state, with object identity as the in-process flight fence.
// An old promise may finish after invalidation but cannot alter a new state.
const joinedStates = new Map<string, JoinedState>();
const JOINED_TTL = 5 * 60_000, PARTIAL_TTL = 2 * 60_000, JOINED_MAX = 500;
const BATCH = 40;

/**
 * Whether this Fedizen's following list holds the groups people joined. Bonfire's Mastodon `accounts/:id/following`
 * lists every followed object (Follows.list_followed without a type), and members follow their groups, so it should;
 * Atlas doesn't take that on trust. `true` once a person's list held a group of the directory; `false` for good once
 * a walk found a joined group missing from a person's complete list. While it is `true`, a complete list is the answer
 * (groups not in it aren't joined) and no relationships are read; otherwise the list only adds what it holds.
 */
let listHoldsGroups: boolean | null = null;

/**
 * The groups this person has joined. Bonfire's groups index has no member filter, so a walk first reads the person's
 * following list (shared with Voices to know, kept 10 min) and keeps the directory's groups in it; where that list is
 * known to hold groups (listHoldsGroups) and was read whole, that is the answer. Otherwise it asks relationships about
 * the rest in bounded background batches.
 */
export async function joinedGroups(userId: string): Promise<JoinedValue | null> {
  const observed = joinedStates.get(userId);
  const forgetObserved = () => {
    if (joinedStates.get(userId) === observed) joinedStates.delete(userId);
  };
  const connection = await (membershipNet.token ?? (await fz()).tokenFor)(userId).catch(() => null);
  if (!connection) { forgetObserved(); return null; }
  const authority = await ownerBatch(userId, connection).catch(() => null);
  if (!authority) { forgetObserved(); return null; }
  const key = await accountKey(connection.access_token).catch(() => '');
  if (!key) { forgetObserved(); return null; }
  const grantId = `${connection.cache_generation ?? 'legacy'}:${key}`;
  // This await may race with a reconnect. Recheck the observed state rather
  // than letting an older lookup overwrite the state installed meanwhile.
  if (!(await authority.mayPublish().catch(() => false))) { forgetObserved(); return null; }
  let state = joinedStates.get(userId);
  if (state?.grantId !== grantId) {
    if (state !== observed) return null;
    if (!state && joinedStates.size >= JOINED_MAX)
      joinedStates.delete(joinedStates.keys().next().value as string);
    state = { grantId, known: new Map() };
    joinedStates.set(userId, state);
  }
  const captured = state;
  const mayPublish = async () => {
    if (joinedStates.get(userId) !== captured) return false;
    const valid = await authority.mayPublish().catch(() => false);
    if (joinedStates.get(userId) !== captured) return false;
    if (!valid) joinedStates.delete(userId);
    return valid;
  };
  const hit = captured.cached;
  if (hit && Date.now() - hit.at < hit.ttl) return (await mayPublish()) ? hit.value : null;
  if (!captured.walking) {
    const walk = walkMemberships(userId, captured, connection, mayPublish)
      .finally(() => { if (captured.walking === walk) captured.walking = undefined; });
    captured.walking = walk;
  }
  const result = await captured.walking.catch(() => null);
  return (await mayPublish()) ? result : null;
}

async function walkMemberships(userId: string, state: JoinedState, connection: OwnerConnection & { account_handle?: string | null },
  mayPublish: () => Promise<boolean>,
): Promise<JoinedValue | null> {
  const dir = await allGroups();
  if (!dir || !(await mayPublish())) return null;
  // Stage changes privately. Never let an invalidated walk mutate the shared
  // previous result or publish partial work before its original grant check.
  const mine = new Map(state.known);
  const started = Date.now();
  const publish = async (value: JoinedValue): Promise<JoinedValue | null> => {
    if (!(await mayPublish()) || joinedStates.get(userId) !== state) return null;
    state.known = mine;
    state.cached = { at: Date.now(), ttl: value.complete ? JOINED_TTL : PARTIAL_TTL, value };
    return value;
  };
  // The following list first: a group in it is joined (a member follows it; membershipFrom). Read with the same
  // captured bearer and publication witness as the relationship batches.
  const list = await followingOf(userId, connection, mayPublish);
  if (joinedStates.get(userId) !== state) return null;
  const listed = new Set(list?.ids ?? []);
  const inList = dir.groups.filter(g => listed.has(g.id));
  for (const g of inList) mine.set(g.id, { member: true, at: started });
  if (inList.length && listHoldsGroups === null) listHoldsGroups = true;
  if (list?.complete && listHoldsGroups === true) {
    // Trusted, but checked: one relationships request (40 groups not in the list, checked longest ago first) per walk.
    // A joined group among them means this Fedizen's lists don't hold every kind of group (a followed announcement
    // channel can prove `true` while joined groups aren't listed): lists stop being trusted and the walk goes on.
    const unlisted = dir.groups.map((g, i) => ({ g, i, at: mine.get(g.id)?.at ?? 0 })).filter(x => !listed.has(x.g.id))
      .sort((a, b) => a.at - b.at || a.i - b.i).slice(0, BATCH).map(x => x.g);
    const spot = unlisted.length ? await readMemberships(userId, connection, unlisted.map(g => g.id), { background: true }, mayPublish).catch(() => null) : null;
    if (joinedStates.get(userId) !== state) return null;
    if (spot?.ok) for (const g of unlisted) mine.set(g.id, { member: spot.memberships[g.id] === 'member', at: started });
    if (!unlisted.some(g => spot?.ok && spot.memberships[g.id] === 'member')) {
      for (const g of dir.groups) if (!listed.has(g.id) && !(spot?.ok && unlisted.includes(g))) mine.set(g.id, { member: false, at: started });
      return publish({ groups: inList, complete: dir.complete });
    }
    listHoldsGroups = false;
  }
  const order = dir.groups.map((g, i) => ({ g, i, at: mine.get(g.id)?.at ?? 0 }))
    .sort((a, b) => a.at - b.at || a.i - b.i).map(x => x.g);
  const batches: Group[][] = [];
  for (let i = 0; i < order.length; i += BATCH) batches.push(order.slice(i, i + BATCH));
  let failed = 0;
  for (let i = 0; i < batches.length; i += 4) {
    if (joinedStates.get(userId) !== state) return null;
    // Every batch uses the ORIGINAL captured bearer and its publication
    // witness, not a new tokenFor lookup that could bind to new consent.
    const results = await Promise.all(batches.slice(i, i + 4).map(b =>
      readMemberships(userId, connection, b.map(g => g.id), { background: true }, mayPublish).catch(() => null)));
    if (joinedStates.get(userId) !== state) return null;
    results.forEach((m, k) => {
      if (!m?.ok) { failed++; return; }
      for (const g of batches[i + k]!) mine.set(g.id, { member: m.memberships[g.id] === 'member', at: started });
    });
  }
  // A joined group missing from a complete following list: this Fedizen's list doesn't hold groups.
  if (list?.complete && dir.groups.some(g => mine.get(g.id)?.member && mine.get(g.id)!.at === started && !listed.has(g.id))) listHoldsGroups = false;
  const inDir = new Set(dir.groups.map(g => g.id));
  for (const id of mine.keys()) if (!inDir.has(id)) mine.delete(id);
  const anyKnown = dir.groups.some(g => mine.has(g.id));
  if (batches.length && !anyKnown) return null;
  return publish({ groups: dir.groups.filter(g => mine.get(g.id)?.member), complete: dir.complete && !failed });
}

/**
 * The person's following list (ids), or null without a handle, or when the original grant no longer stands after the
 * read; never throws. Background work, as the relationship checks are (fedizen-instance-budget.ts).
 */
async function followingOf(userId: string, connection: OwnerConnection & { account_handle?: string | null },
  mayPublish: () => Promise<boolean>,
): Promise<{ ids: string[]; complete: boolean } | null> {
  try {
    if (!connection.account_handle) return null;
    const read = membershipNet.following ?? (await import('./fedibuzz-follows.server')).following;
    const list = await read(userId, connection.access_token, connection.account_handle, { background: true });
    return (await mayPublish()) ? list : null;
  } catch { return null; }
}
/** Invalidate the whole flight identity, not just the currently cached list. */
export function forgetJoinedGroups(userId?: string) {
  if (userId) joinedStates.delete(userId);
  else { joinedStates.clear(); directory = null; listHoldsGroups = null; }
}

/** The latest posts across every group Fedizen knows (Bonfire's "All known groups" feed). */
export async function latestInGroups(): Promise<GroupPost[] | null> {
  const d = await gql<{ feedActivities?: { edges?: { node: BonfireActivityNode }[] } }>(FEED, { subjects: null });
  return d?.feedActivities ? groupPosts((d.feedActivities.edges ?? []).map(e => e.node)) : null;
}

/* ── Membership through the person's Fedizen connection ─────────────────────────────────────────── */

type Conn = (OwnerConnection & { scope?: string | null; account_handle?: string | null }) | null;
// Test seam only. Production uses the canonical PostgreSQL-backed witness;
// never trust a browser-supplied user or infer consent from a bearer alone.
export const membershipNet: {
  token?: (userId: string) => Promise<Conn>;
  send?: typeof import('./fedizen.server').fedizenSend;
  get?: typeof import('./fedizen.server').fedizenGet;
  begin?: typeof beginOwnerReadBatch;
  following?: (userId: string, token: string, handle: string, opts: { background?: boolean }) => Promise<{ ids: string[]; complete: boolean }>;
} = {};
const ownerBatch = (userId: string, connection: OwnerConnection): Promise<OwnerReadBatch | null> =>
  (membershipNet.begin ?? beginOwnerReadBatch)(userId, connection);
const fz = () => import('./fedizen.server');

/** Your membership of each group, from Fedizen's relationships (members follow their groups). */
export async function memberships(userId: string, ids: string[], opts: { background?: boolean } = {}): Promise<{ ok: true; memberships: Record<string, Membership> } | { ok: false; reason: MembershipProblem }> {
  const t = await (membershipNet.token ?? (await fz()).tokenFor)(userId);
  if (!t) return { ok: false, reason: 'not-connected' };
  // A cached bearer is not cross-replica consent. One SQL preflight per
  // bounded relationship batch, and one postflight before releasing the body.
  const authority = await ownerBatch(userId, t).catch(() => null);
  if (!authority) return { ok: false, reason: 'failed' };
  return readMemberships(userId, t, ids, opts, () => authority.mayPublish().catch(() => false));
}

async function readMemberships(userId: string, t: OwnerConnection, ids: string[], opts: { background?: boolean },
  mayPublish: () => Promise<boolean>,
): Promise<{ ok: true; memberships: Record<string, Membership> } | { ok: false; reason: MembershipProblem }> {
  if (!(await mayPublish())) return { ok: false, reason: 'failed' };
  const q = ids.map(id => `id%5B%5D=${encodeURIComponent(id)}`).join('&');
  const { withOwnerReadDispatch } = await import('./owner-read-dispatch.server');
  const get = membershipNet.get ?? (await fz()).fedizenGet;
  const r = await withOwnerReadDispatch(userId, t, { mayPublish, mayWrite: async () => false },
    () => get(t.access_token, `/api/v1/accounts/relationships?${q}`, opts.background ? { background: true } : {}));
  if (r.status !== 200) return { ok: false, reason: problemFromStatus(r.status) };
  if (!Array.isArray(r.data)) return { ok: false, reason: 'failed' };
  const out: Record<string, Membership> = {};
  for (const rel of r.data) if (rel && typeof rel === 'object' && typeof (rel as { id?: unknown }).id === 'string') out[(rel as { id: string }).id] = membershipFrom(rel);
  if (!(await mayPublish())) return { ok: false, reason: 'failed' };
  return { ok: true, memberships: out };
}

/** Joins (or follows, for an announcement channel) or leaves a group as the signed-in person. */
export async function setMembership(userId: string, id: string, action: GroupAction, on: boolean): Promise<{ ok: true; membership: Membership } | { ok: false; reason: MembershipProblem }> {
  const t = await (membershipNet.token ?? (await fz()).tokenFor)(userId);
  if (!t) return { ok: false, reason: 'not-connected' };
  if (!hasScope(t.scope, 'write')) return { ok: false, reason: 'needs-permission' };
  const authority = await ownerBatch(userId, t).catch(() => null);
  if (!authority) return { ok: false, reason: 'failed' };
  const mayWrite = ownerWriteGuard(authority);
  if (!(await mayWrite())) return { ok: false, reason: 'failed' };
  const path = action === 'follow'
    ? `/api/v1/accounts/${encodeURIComponent(id)}/${on ? 'follow' : 'unfollow'}`
    : `/api/v1-bonfire/groups/${encodeURIComponent(id)}/${on ? 'join' : 'leave'}`;
  // Transport checks ORIGINAL owner/generation after any shared budget wait.
  // A stale grant must cause zero mutation egress and never be auto-retried.
  const r = await (membershipNet.send ?? (await fz()).fedizenSend)(t.access_token, 'POST', path, undefined, mayWrite);
  // Withhold acknowledgement if another replica withdrew consent in-flight;
  // a potentially committed remote mutation is never blindly repeated.
  if (!(await mayWrite())) return { ok: false, reason: 'failed' };
  forgetJoinedGroups(userId);
  // The following list holds the group now (or no longer).
  void import('./fedibuzz-follows.server').then(m => m.forgetRelayFollows(userId)).catch(() => {});
  if (r.status < 200 || r.status >= 300) return { ok: false, reason: problemFromStatus(r.status) };
  return { ok: true, membership: membershipFrom(r.data) };
}
