import { beforeEach, describe, expect, test } from 'bun:test';
import { loopsEmbedFor, videoFromNote, videoFromObject } from '../src/lib/fedi-video';
import { fromStatuses, type FedizenPost } from '../src/lib/fedizen-feed';
import { _clearOriginVideoForTests, mayResolveOriginVideo, originVideoOf, originVideosFor, parsePublicOriginVideo } from '../src/lib/origin-video.server';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const ACTOR = 'https://loops.example.org/ap/users/123';
const ID = 'https://loops.example.org/ap/users/123/video/987';
const MP4 = 'https://media.example.org/loops/987'; // extensionless: MIME must come from AP, not a filename guess.
const DOC = {
  type: 'Note', id: ID, attributedTo: ACTOR, to: [PUBLIC], cc: [],
  url: 'https://loops.example.org/v/Abc12345',
  content: 'A short video from Loops',
  attachment: [{ type: 'Document', mediaType: 'video/mp4', url: MP4, width: 720, height: 1280 }],
  preview: { type: 'Image', url: { href: 'https://media.example.org/thumb/987', mediaType: 'image/jpeg' }, width: 720, height: 1280 },
};
const videoStatus = (more: Partial<FedizenPost> = {}): FedizenPost => ({
  id: 'fedizen-status', statusId: 'fedizen-status', uri: ID, actor: ACTOR, url: 'https://fedizen.net/post/one',
  author: 'Creator', handle: '@creator@loops.example.org', paragraphs: ['A short video'], visibility: 'public', ...more,
});
const response = (body: unknown, uri = ID, type = 'application/activity+json') =>
  ({ url: uri, type, text: JSON.stringify(body) });
beforeEach(() => _clearOriginVideoForTests());

describe('Loops federated Note playback and opt-in embeds', () => {
  test('reads an extensionless original MP4 because publisher explicitly declares video/mp4', () => {
    const v = videoFromNote(DOC);
    expect(v).toMatchObject({
      url: 'https://loops.example.org/v/Abc12345',
      sources: [{ src: MP4, type: 'video/mp4' }],
      poster: 'https://media.example.org/thumb/987',
      aspect: 720 / 1280,
      embed: 'https://loops.example.org/embed/Abc12345',
    });
  });
  test('not every generic URL or non-video document is allowed to become a player', () => {
    expect(videoFromNote({ ...DOC, attachment: [{ type: 'Document', mediaType: 'image/png', url: MP4 }] })).toBeNull();
    expect(videoFromNote({ ...DOC, attachment: [{ type: 'Document', url: MP4 }] })).toBeNull();
    expect(videoFromNote({ ...DOC, attachment: [{ type: 'Document', mediaType: 'video/mp4', url: 'javascript:alert(1)' }] })).toBeNull();
    expect(videoFromNote({ ...DOC, attachment: [{ type: 'Document', mediaType: 'video/mp4', url: 'http://media.example.org/987' }] })).toBeNull();
    expect(videoFromNote({ ...DOC, type: 'Article' })).toBeNull();
  });
  test('the opt-in iframe must be the same origin and a verified Loops watch-path', () => {
    expect(loopsEmbedFor(ID, 'https://evil.example.org/v/Abc12345')).toBeUndefined();
    expect(loopsEmbedFor(ID, 'https://loops.example.org/v/Abc12345?autoplay=1')).toBeUndefined();
    expect(loopsEmbedFor(ID, 'https://loops.example.org/v/Abc12345')).toBe('https://loops.example.org/embed/Abc12345');
    expect(loopsEmbedFor(ID, 'https://loops.example.org/@alice')).toBeUndefined();
  });
});

describe('origin-only federation video recovery', () => {
  test('only known video object paths with a public status are fetched', () => {
    expect(mayResolveOriginVideo(videoStatus())).toBe(true);
    expect(mayResolveOriginVideo(videoStatus({ visibility: 'private' }))).toBe(false);
    expect(mayResolveOriginVideo(videoStatus({ visibility: 'unlisted' }))).toBe(false);
    expect(mayResolveOriginVideo(videoStatus({ video: videoFromNote(DOC)! }))).toBe(false);
    expect(mayResolveOriginVideo(videoStatus({ uri: 'https://loops.example.org/ap/users/123/status/987' }))).toBe(false);
    expect(mayResolveOriginVideo(videoStatus({ uri: 'https://127.0.0.1/videos/watch/ABC12345' }))).toBe(false);
    expect(mayResolveOriginVideo(videoStatus({ actor: undefined }))).toBe(false);
  });
  test('verifies exact origin object ID, public addressing and source author', async () => {
    const good = await originVideoOf(videoStatus(), async url => response(DOC, url));
    expect(good?.video.sources[0]?.src).toBe(MP4);
    expect(good?.authors).toEqual([ACTOR]);
    _clearOriginVideoForTests();
    expect(await originVideoOf(videoStatus({ actor: 'https://loops.example.org/ap/users/other' }), async () => response(DOC))).toBeNull();
    for (const object of [
      { ...DOC, to: [], cc: [] },
      { ...DOC, to: ['https://loops.example.org/users/private'] },
      { ...DOC, id: 'https://evil.example.org/fake' },
    ]) expect(parsePublicOriginVideo(ID, response(object))).toBeNull();
    // Parse succeeds for a *public* video regardless of actor; authorization
    // occurs against the exact Fedizen status on the originVideoOf boundary.
    _clearOriginVideoForTests();
    expect(await originVideoOf(videoStatus(), async () =>
      response({ ...DOC, attributedTo: 'https://evil.example.org/users/other' }))).toBeNull();
    expect(parsePublicOriginVideo(ID, response(DOC, 'https://evil.example.org/redirect'))).toBeNull();
    expect(parsePublicOriginVideo(ID, response(DOC, ID, 'text/html'))).toBeNull();
  });
  test('origin sensitive flag never downgraded', async () => {
    const result = await originVideoOf(videoStatus(), async () => response({ ...DOC, sensitive: true }));
    expect(result?.sensitive).toBe(true);
  });
  test('a real PeerTube Video with a permitted embed is understood without fetching channel accounts', () => {
    const id = 'https://tube.example.org/videos/watch/59353f51-17a1-4dd7-9935-e74c5e4ae1e2';
    const account = 'https://tube.example.org/accounts/author';
    const channel = 'https://tube.example.org/video-channels/author_channel';
    const pt = { type: 'Video', id, attributedTo: [account, channel], to: [PUBLIC],
      url: [{ type: 'Link', mediaType: 'text/html', href: id }],
      embedUrl: 'https://tube.example.org/videos/embed/59353f51-17a1-4dd7-9935-e74c5e4ae1e2',
    };
    const result = parsePublicOriginVideo(id, response(pt, id));
    expect(result?.video.embed).toBe(pt.embedUrl);
    expect(result?.video.sources).toEqual([]);
    expect(result?.authors).toEqual([account, channel]);
    expect(videoFromObject({ ...pt, embedUrl: null })).toBeNull();
  });
  test('caps origin reads and shares one lookup per object ID', async () => {
    let reads = 0;
    const read = async () => { reads++; return response(DOC); };
    const input = Array(12).fill(null).map((_, i) => videoStatus({ id: String(i) }));
    const found = await originVideosFor(input, 1000, read);
    expect(found.size).toBe(1);
    expect(reads).toBe(1);
  });
  test('Mastodon REST status without an attachment can recover Loops media via origin', async () => {
    const [p] = fromStatuses([{ id: 'fedizen-status', uri: ID,
      visibility: 'public', account: { acct: 'creator@loops.example.org', uri: ACTOR },
      content: '<p>A short video from Loops</p>', media_attachments: [] }] as never);
    expect(p.video).toBeUndefined();
    expect(mayResolveOriginVideo(p)).toBe(true);
    const found = await originVideoOf(p, async () => response(DOC));
    expect(found?.video.sources[0]?.src).toBe(MP4);
  });
});
