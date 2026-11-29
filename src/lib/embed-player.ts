import { useSyncExternalStore } from 'react';
import type { MediaEmbed } from './media-embeds';
import { claimMedia, releaseMedia } from './media-focus';

/**
 * The one service player (YouTube, Spotify…) playing in Atlas, kept alive while the reader scrolls and moves between
 * pages, after Arc's Mini Player. An iframe reloads whenever it is moved in the DOM, so it is never moved: it lives in
 * one fixed layer on <body> (EmbedStage), drawn over its post while the post is on screen and docked in a corner when
 * it isn't. Posts only say where they are (their slot); this store keeps what's playing and where it belongs.
 */
export type EmbedPlaying = { key: string; embed: MediaEmbed; title?: string; url: string };
export type EmbedState = {
  now?: EmbedPlaying;
  /** The post's player box, while one showing this embed is mounted. */
  slot: HTMLElement | null;
  /** The reader folded the docked player into a small pill (it keeps playing). */
  collapsed: boolean;
};

const OWNER = 'embed';
let state: EmbedState = { slot: null, collapsed: false };
const listeners = new Set<() => void>();
const emit = (next: EmbedState) => { state = next; listeners.forEach(l => l()); };

/** Start a player for a post. Anything else playing in Atlas stops (media-focus). */
export function playEmbed(now: EmbedPlaying, slot: HTMLElement | null) {
  claimMedia(OWNER, closeEmbed);
  emit({ now, slot, collapsed: false });
}

/** A post showing the playing embed mounted (or remounted after a page change): it becomes its home again. */
export function attachEmbedSlot(key: string, slot: HTMLElement) {
  if (state.now?.key === key && state.slot !== slot) emit({ ...state, slot });
}
/** That post went away: the player stays, docked. */
export function detachEmbedSlot(key: string, slot: HTMLElement) {
  if (state.now?.key === key && state.slot === slot) emit({ ...state, slot: null });
}

export function setEmbedCollapsed(collapsed: boolean) {
  if (state.now && state.collapsed !== collapsed) emit({ ...state, collapsed });
}

/** Stop and unload the player (an iframe can't be paused from outside). */
export function closeEmbed() {
  if (!state.now) return;
  releaseMedia(OWNER);
  emit({ slot: null, collapsed: false });
}

/** Height of an audio player when docked: compact layouts the services offer, so the dock stays small. */
export function dockedHeight(embed: MediaEmbed): number {
  const h = embed.height ?? 152;
  if (embed.provider === 'amazon-music') return Math.min(h, 250);
  return Math.min(h, embed.provider === 'spotify' ? 152 : 176);
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const IDLE: EmbedState = { slot: null, collapsed: false };
export function useEmbedPlayer(): EmbedState {
  return useSyncExternalStore(subscribe, () => state, () => IDLE);
}
export const embedPlayerState = () => state;
