import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireSupabaseAuth } from '@/integrations/supabase/auth-middleware';
import type { Group, GroupPost, Membership, MembershipProblem } from './groups';
import { assertFedizenSessionIntent } from './fedizen-feed';

const server = () => import('./groups.server');

export type GroupsPage = { groups: Group[]; next: string | null; error?: 'unavailable' };
export type LatestResult = { latest: GroupPost[]; error?: 'unavailable' };
export type GroupResult = { group: Group; topics: Group[]; posts: GroupPost[]; postsError?: 'unavailable' } | { group: null; error: 'not-found' | 'unavailable' };

/** One page of Fedizen's groups directory (100 categories; groups and topics), newest first. Public. */
export const getGroups = createServerFn({ method: 'GET' })
  .inputValidator(d => z.object({ after: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional() }).parse(d ?? {}))
  .handler(async ({ data }): Promise<GroupsPage> => {
    const r = await (await server()).listGroups(data.after);
    return r ?? { groups: [], next: null, error: 'unavailable' };
  });

/** The latest posts across every group Fedizen knows. Public. */
export const getLatestInGroups = createServerFn({ method: 'GET' }).handler(async (): Promise<LatestResult> => {
  const latest = await (await server()).latestInGroups();
  return latest ? { latest } : { latest: [], error: 'unavailable' };
});

export const getGroup = createServerFn({ method: 'GET' })
  .inputValidator(d => z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }).parse(d))
  .handler(async ({ data }): Promise<GroupResult> => {
    const r = await (await server()).getGroup(data.id);
    return r === null ? { group: null, error: 'unavailable' } : r === 'not-found' ? { group: null, error: 'not-found' } : r;
  });

const groupId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** Your membership of these groups (needs a Fedizen connection). */
export const getMemberships = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ ids: z.array(groupId).min(1).max(40), expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; memberships: Record<string, Membership> } | { ok: false; reason: MembershipProblem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    return (await server()).memberships(context.userId, data.ids);
  });

/** Join or leave a group (follow or unfollow, for an announcement channel) as you, on Fedizen. */
export const setGroupMembership = createServerFn({ method: 'POST' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ id: groupId, action: z.enum(['join', 'follow']), on: z.boolean(), expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<{ ok: true; membership: Membership } | { ok: false; reason: MembershipProblem }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    return (await server()).setMembership(context.userId, data.id, data.action, data.on);
  });

/** The groups you've joined on Fedizen, for your profile's Groups tab (joinedGroups: owner-fenced, kept 5 minutes).
 *  `complete: false` when Fedizen couldn't be asked about every group yet. */
export const getMyGroups = createServerFn({ method: 'GET' }).middleware([requireSupabaseAuth])
  .inputValidator(d => z.object({ expectedAtlasUserId: z.string().uuid() }).parse(d))
  .handler(async ({ data, context }): Promise<{ groups: Group[]; complete: boolean; error?: 'unavailable' }> => {
    assertFedizenSessionIntent(data.expectedAtlasUserId, context.userId);
    const joined = await (await server()).joinedGroups(context.userId).catch(() => null);
    return joined ? { groups: joined.groups, complete: joined.complete } : { groups: [], complete: false, error: 'unavailable' };
  });
