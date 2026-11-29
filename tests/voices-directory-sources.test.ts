import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  MISSKEY_PROVIDERS, MASTODON_DIRECTORIES,
  misskeyDirectoryVoices, loopsDirectoryVoices, mastodonDirectoryVoices, pixelfedDirectoryVoices,
} from '../src/lib/voice-directory-sources';
import { curatedVisualVoices, ghostVoices, videoVoices, voicesPage, VOICES_PER_PAGE } from '../src/lib/voices';
import { readFileSync } from 'node:fs';
import { parseHandle } from '../src/lib/article-author';
import { notFollowed } from '../src/components/social/VoicesToKnow';

describe('directory-listed creator sources, strictly public', () => {
  const misskey = MISSKEY_PROVIDERS[0];
  test('Misskey and its forks use only discoverable, local, public creator accounts', () => {
    const maker = { username: 'illustrator', host: null, name: 'Illustrator',
      description: 'Artist and illustrator, drawing a new digital comic every week',
      followersCount: 1200, avatarUrl: 'https://misskey.io/avatar.png' };
    const users = [
      maker, { ...maker, username: 'locked', isLocked: true },
      { ...maker, username: 'bot', isBot: true },
      { ...maker, username: 'notdiscoverable', isExplorable: false },
      { ...maker, username: 'remote', host: 'other.example' },
      { ...maker, username: 'few', followersCount: 12 },
      { ...maker, username: 'empty', description: '' },
      { ...maker, username: 'wrong/url', followersCount: 240 },
      { ...maker, username: 'badimage', avatarUrl: 'http://127.0.0.1/secret' },
    ];
    const result = misskeyDirectoryVoices(users, misskey);
    expect(result.map(x => x.handle)).toEqual(['@illustrator@misskey.io', '@badimage@misskey.io']);
    expect(result[0]).toMatchObject({ network: 'Misskey', category: 'popular',
      followers: 1200, url: 'https://misskey.io/@illustrator' });
    expect(result[1].avatar).toBeUndefined();
    for (const p of MISSKEY_PROVIDERS) {
      expect(misskeyDirectoryVoices([maker], p)[0].handle).toBe(`@illustrator@${p.host}`);
    }
  });

  test('Loops lists top *approved Starter Kit appearances*, not fictitious follower counts', () => {
    const row = { username: 'maker', name: 'Motion Creator', avatar: 'https://loopsusercontent.com/avatar.png',
      total_kits: '12', id: '20' };
    const result = loopsDirectoryVoices({ data: { top_creators: [
      row, { ...row, username: 'one', total_kits: 1 },
      { ...row, username: 'zero', total_kits: 0 },
      { ...row, username: 'unsafe/username' },
    ] } });
    expect(result.map(v => v.handle)).toEqual(['@maker@loops.video', '@one@loops.video']);
    expect(result[0]).toMatchObject({ category: 'video', network: 'Loops',
      url: 'https://loops.video/@maker' });
    expect(result[0].followers).toBeUndefined();
    expect(loopsDirectoryVoices([{ username: 'maker' }])).toEqual([]);
    expect(loopsDirectoryVoices({ data: { top_creators: null } })).toEqual([]);
  });

  test('Mastodon directory only returns the opted-in, local, active public creator rows', () => {
    const dir = MASTODON_DIRECTORIES[0];
    const artist = { username: 'artist', acct: 'artist', display_name: 'A Painter',
      url: 'https://mastodon.art/@artist', avatar: 'https://mastodon.art/media/a.jpg',
      note: '<p>Painter and illustrator who makes original artwork.</p>',
      followers_count: 210 };
    const records = [
      artist,
      { ...artist, username: 'hidden', acct: 'hidden', discoverable: false },
      { ...artist, username: 'locked', acct: 'locked', locked: true },
      { ...artist, username: 'bot', acct: 'bot', bot: true },
      { ...artist, username: 'remote', acct: 'remote@example.org' },
      { ...artist, username: 'wrong', acct: 'wrong', url: 'https://evil.example/@wrong' },
      { ...artist, username: 'bare', acct: 'bare', note: '<p>Hello</p>' },
      { ...artist, username: 'newbie', acct: 'newbie', followers_count: 2 },
    ];
    expect(mastodonDirectoryVoices(records, dir).map(x => x.handle)).toEqual(['@artist@mastodon.art']);
    expect(mastodonDirectoryVoices(records, dir)[0]).toMatchObject({ category: 'popular',
      followers: 210, network: 'Mastodon' });
    expect(MASTODON_DIRECTORIES.map(x => x.host)).toContain('wandering.shop');
  });

  test('Pixelfed tokenless public directory selects active photo artists with validated own-origin URLs', () => {
    const base = { id: 2, username: 'artist', name: 'Artist',
      url: 'https://pixelfed.social/artist', avatar: 'https://pixelfed.social/media/artist.jpg',
      followers_count: 530, statuses_count: 54, bio: 'Photographer and visual artist documenting street scenes.' };
    const result = pixelfedDirectoryVoices({ data: [
      base,
      { ...base, username: 'writer', url: 'https://evil.example/writer' },
      { ...base, username: 'few', url: 'https://pixelfed.social/few', followers_count: 2 },
      { ...base, username: 'inactive', url: 'https://pixelfed.social/inactive', statuses_count: 0 },
      { ...base, username: 'no-bio', url: 'https://pixelfed.social/no-bio', bio: '' },
      { ...base, username: 'sneaky', url: 'https://pixelfed.social/other' },
      { ...base, username: 'badimage', url: 'https://pixelfed.social/badimage', avatar: 'http://127.0.0.1/image.png' },
    ] });
    expect(result.map(v => v.handle)).toEqual(['@artist@pixelfed.social', '@badimage@pixelfed.social']);
    expect(result[0]).toMatchObject({ category: 'popular', network: 'Pixelfed', followers: 530 });
    expect(result[1].avatar).toBeUndefined();
    expect(pixelfedDirectoryVoices([])).toEqual([]);
    expect(pixelfedDirectoryVoices({ data: {} })).toEqual([]);
  });

  test('Ghost candidates are documented ActivityPub handles from its public Social Web directory', () => {
    expect(ghostVoices.length).toBeGreaterThanOrEqual(10);
    expect(ghostVoices.every(x => x.network === 'Ghost' && !!parseHandle(x.handle) && x.url.startsWith('https://'))).toBe(true);
    expect(new Set(ghostVoices.map(x => x.handle.toLowerCase())).size).toBe(ghostVoices.length);
    expect(ghostVoices.some(x => x.topic === 'Music')).toBe(true);
    expect(ghostVoices.some(x => x.topic.includes('journalism'))).toBe(true);
  });
});

describe('curated Owncast and Pixelfed candidate coverage', () => {
  test('documented public creator handles are valid, unique, and carry no fabricated follower count', () => {
    const owncast = videoVoices.filter(v => v.network === 'Owncast');
    const candidates = [...curatedVisualVoices, ...owncast];
    expect(curatedVisualVoices.length).toBeGreaterThanOrEqual(5);
    expect(owncast.length).toBeGreaterThanOrEqual(5);
    expect(candidates.every(v => !!parseHandle(v.handle) && v.url.startsWith('https://'))).toBe(true);
    expect(candidates.every(v => v.followers === undefined)).toBe(true);
    expect(new Set(candidates.map(v => v.handle.toLowerCase())).size).toBe(candidates.length);
    expect(candidates.every(v => v.category === 'popular' || v.category === 'video')).toBe(true);
  });
  test('a Pixelfed artist and an Owncast streamer disappear as soon as their handles are followed', () => {
    const selected = [...curatedVisualVoices, ...videoVoices.filter(v => v.network === 'Owncast')];
    const owncast = videoVoices.find(v => v.network === 'Owncast')!;
    const filtered = notFollowed(selected, ['theweeowl@pixelfed.art'], [owncast.handle]);
    expect(filtered).toHaveLength(selected.length - 2);
    expect(filtered.some(v => v.handle.toLowerCase() === '@theweeowl@pixelfed.art')).toBe(false);
    expect(filtered.some(v => v.handle === owncast.handle)).toBe(false);
  });
  test('both groups are added to the central, public-only pool before user-specific filtering', () => {
    const source = readFileSync('src/lib/voices.server.ts', 'utf8');
    expect(source).toContain('...ghostVoices, ...curatedVisualVoices,');
    expect(source).toContain('...podcastVoices, ...videoVoices,');
  });
});

describe('safe creator image presentation', () => {
  test('desktop and phone use the same recoverable avatar element', () => {
    const avatar = readFileSync('src/components/social/VoiceAvatar.tsx', 'utf8');
    const desktop = readFileSync('src/components/social/VoicesToKnow.tsx', 'utf8');
    const phone = readFileSync('src/components/f7/Discover.tsx', 'utf8');
    expect(avatar).toContain('isPublicHttpsUrl(voice.avatar)');
    expect(avatar).toContain('avatarUsable(voice.avatar)');
    expect(avatar).toContain('noteFailedAvatar(source)');
    // Framework7 assigns slots to direct ListItem children from their
    // component props, not merely DOM attributes on nested output.
    expect(avatar).toContain("slot?: 'media'");
    expect(avatar).toContain('slot={slot}');
    expect(avatar).toContain('update(n => n + 1)');
    expect(avatar).toContain('referrerPolicy="no-referrer"');
    expect(desktop).toContain('<VoiceAvatar voice={v} />');
    expect(phone).toContain('<VoiceAvatar voice={x} phone slot="media" />');
  });
});

describe('follow-aware replacement, not just hiding cards', () => {
  test('following a suggested creator immediately fills the page with the next eligible voice', () => {
    const list = Array.from({ length: 12 }, (_, i) => ({
      id: String(i), handle: `@person${i}@misskey.io`, url: `https://misskey.io/@person${i}`,
      name: `Artist ${i}`, network: 'Misskey', topic: 'Art', bio: '',
    }));
    const first = voicesPage(0, notFollowed(list, []), VOICES_PER_PAGE);
    expect(first).toHaveLength(6);
    const after = voicesPage(0, notFollowed(list, ['person0@misskey.io'], ['person1@misskey.io']), VOICES_PER_PAGE);
    expect(after).toHaveLength(6);
    expect(after[0].handle).toBe('@person2@misskey.io');
    expect(after.map(x => x.handle)).not.toContain('@person0@misskey.io');
    expect(after.map(x => x.handle)).not.toContain('@person1@misskey.io');
  });
  test('no duplicates even after filtering a repeated creator handle and page wrapping', () => {
    const entries = ghostVoices.slice(0, 8);
    const selected = notFollowed(entries, [parseHandle(entries[0].handle)!]);
    expect(selected).toHaveLength(7);
    expect(voicesPage(0, selected).map(x => x.id)).toHaveLength(6);
  });
});
