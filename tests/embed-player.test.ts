import { afterEach, describe, expect, test } from 'bun:test';
import { attachEmbedSlot, closeEmbed, detachEmbedSlot, embedPlayerState, playEmbed, registerEmbedStage, setEmbedCollapsed, unregisterEmbedStage } from '../src/lib/embed-player';
import { claimMedia, releaseMedia } from '../src/lib/media-focus';
import type { MediaEmbed } from '../src/lib/media-embeds';

const yt: MediaEmbed = { provider: 'youtube', name: 'YouTube', src: 'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ', kind: 'video', aspect: 16 / 9, allow: 'autoplay', sandbox: 'allow-scripts allow-same-origin' };
const sp: MediaEmbed = { provider: 'spotify', name: 'Spotify', src: 'https://open.spotify.com/embed/track/4uLU6hMCjMI75M1A2tKUQC', kind: 'audio', height: 352, allow: 'autoplay', sandbox: 'allow-scripts allow-same-origin' };
const slot = () => ({ isConnected: true }) as unknown as HTMLElement;
const play = (embed: MediaEmbed, s: HTMLElement | null, url = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ') => playEmbed({ key: embed.src, embed, title: 'Big Buck Bunny', url }, s);

const stages: number[] = [];
const stage = () => { const id = registerEmbedStage(); stages.push(id); return id; };
afterEach(() => { closeEmbed(); while (stages.length) unregisterEmbedStage(stages.pop()!); });

describe('The one service player', () => {
  test('a link is drawn by the stage when one is mounted, and played in its post when none is', () => {
    play(yt, slot());
    expect(embedPlayerState().now?.hosted).toBe(false);
    closeEmbed();
    stage();
    play(yt, slot());
    expect(embedPlayerState().now?.hosted).toBe(true);
  });

  test('only the first stage draws it, so a second never plays it twice; losing every stage stops it', () => {
    const a = stage(), b = stage();
    expect(embedPlayerState().stage).toBe(a);
    play(yt, slot());
    unregisterEmbedStage(a); stages.splice(stages.indexOf(a), 1);
    expect(embedPlayerState().stage).toBe(b);
    expect(embedPlayerState().now).toBeTruthy();
    unregisterEmbedStage(b); stages.splice(stages.indexOf(b), 1);
    expect(embedPlayerState().now).toBeUndefined();
  });

  test('every post showing the link is a place for it; the tapped one comes first; leaving keeps it playing', () => {
    stage();
    const tapped = slot(), thread = slot(), other = slot();
    play(yt, tapped);
    attachEmbedSlot(yt.src, thread);
    attachEmbedSlot(yt.src, thread);
    attachEmbedSlot(sp.src, other); // another link: not this player's
    expect(embedPlayerState().slots).toEqual([tapped, thread]);
    detachEmbedSlot(yt.src, tapped);
    expect(embedPlayerState().slots).toEqual([thread]);
    detachEmbedSlot(yt.src, thread);
    expect(embedPlayerState().slots).toEqual([]);
    expect(embedPlayerState().now?.key).toBe(yt.src);
  });

  test('one thing plays at a time: Atlas audio stops it, and it stops Atlas audio', () => {
    stage();
    let paused = 0;
    claimMedia('audio', () => { paused++; });
    play(sp, slot());
    expect(paused).toBe(1);
    claimMedia('audio', () => { paused++; });
    expect(embedPlayerState().now).toBeUndefined();
    releaseMedia('audio');
  });

  test('a new link replaces the old one and starts unfolded; folding needs something playing', () => {
    stage();
    setEmbedCollapsed(true);
    expect(embedPlayerState().collapsed).toBe(false);
    play(yt, slot());
    setEmbedCollapsed(true);
    play(sp, slot());
    expect(embedPlayerState()).toMatchObject({ collapsed: false, now: { key: sp.src } });
  });

  test("only an https post link is kept for 'back to the post'", () => {
    stage();
    play(yt, slot(), 'javascript:alert(1)');
    expect(embedPlayerState().now?.url).toBe('');
    play(yt, slot(), 'https://www.youtube.com/watch?v=aqz-KE-bpKQ');
    expect(embedPlayerState().now?.url).toBe('https://www.youtube.com/watch?v=aqz-KE-bpKQ');
  });
});
