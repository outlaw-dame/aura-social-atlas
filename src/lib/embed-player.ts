import { useSyncExternalStore } from 'react';
import type { MediaEmbed } from './media-embeds';
import { claimMedia, releaseMedia } from './media-focus';

/**
 * The one service player (YouTube, Spotify…) playing in Atlas, kept alive while the reader scrolls and moves between
 * pages, after Arc's Mini Player. An iframe reloads whenever it is moved in the DOM, so it is never moved: it lives in
 * one fixed layer on <body> (EmbedStage, mounted once at the root of the app so route changes don't remount it), drawn
 * over its post while the post is on screen and docked in a corner when it isn't. Posts only say where they are
 * (their slots); this store keeps what's playing and where it may be drawn.
 */
export type EmbedPlaying = {
  key: string;
  embed: MediaEmbed;
  title?: string;
  url: string;
  /** A stage was mounted when it started, so the stage draws it. Otherwise (a page rendered without one) the post
   *  plays it in place, as before the mini player: never both, so it never plays twice. */
  hosted: boolean;
};
export type EmbedState = {
  now?: EmbedPlaying;
  /** Boxes of the mounted posts showing this link (the same link can be in more than one post, or in a post that's
   *  also open in a thread or a profile). The one the reader tapped first; the stage draws over the first one shown. */
  slots: readonly HTMLElement[];
  /** The reader folded the docked player into a small pill (it keeps playing). */
  collapsed: boolean;
  /** The stage that draws the player: the first mounted, so a second one mounted by mistake never adds an iframe. */
  stage: number | null;
};

const OWNER = 'embed';
let state: EmbedState = { slots: [], collapsed: false, stage: null };
const listeners = new Set<() => void>();
const emit = (next: EmbedState) => { state = next; listeners.forEach(l => l()); };

const stages: number[] = [];
let nextStage = 1;
/** A stage mounted: it draws the player if it's the only (or first) one. */
export function registerEmbedStage(): number {
  const id = nextStage++;
  stages.push(id);
  if (state.stage !== stages[0]) emit({ ...state, stage: stages[0] });
  return id;
}
export function unregisterEmbedStage(id: number) {
  const i = stages.indexOf(id);
  if (i < 0) return;
  stages.splice(i, 1);
  const stage = stages[0] ?? null;
  // With no stage left, nothing can draw the player: stop it rather than play on unseen.
  if (stage === null && state.now?.hosted) { releaseMedia(OWNER); emit({ slots: [], collapsed: false, stage }); return; }
  if (state.stage !== stage) emit({ ...state, stage });
}

/** Only links to services' own players, as media-embeds builds them, and the post's https link are ever kept. */
const safeUrl = (url: string) => (/^https:\/\//i.test(url) ? url : '');

/** Start a player for a post. Anything else playing in Atlas stops (media-focus). */
export function playEmbed(now: Omit<EmbedPlaying, 'hosted'>, slot: HTMLElement | null) {
  claimMedia(OWNER, closeEmbed);
  emit({ ...state, now: { ...now, url: safeUrl(now.url), hosted: state.stage !== null }, slots: slot ? [slot] : [], collapsed: false });
}

/** A post showing the playing link mounted (or remounted after a page change): it's a place the player may be drawn. */
export function attachEmbedSlot(key: string, slot: HTMLElement) {
  if (state.now?.key === key && !state.slots.includes(slot)) emit({ ...state, slots: [...state.slots, slot] });
}
/** That post went away: the player stays (docked if no other post shows it). */
export function detachEmbedSlot(key: string, slot: HTMLElement) {
  if (state.now?.key === key && state.slots.includes(slot)) emit({ ...state, slots: state.slots.filter(s => s !== slot) });
}

export function setEmbedCollapsed(collapsed: boolean) {
  if (state.now && state.collapsed !== collapsed) emit({ ...state, collapsed });
}

/** Stop and unload the player (an iframe can't be paused from outside). */
export function closeEmbed() {
  if (!state.now) return;
  releaseMedia(OWNER);
  emit({ slots: [], collapsed: false, stage: state.stage });
}

/** Height of an audio player when docked: compact layouts the services offer, so the dock stays small. */
export function dockedHeight(embed: MediaEmbed): number {
  const h = embed.height ?? 152;
  if (embed.provider === 'amazon-music') return Math.min(h, 250);
  return Math.min(h, embed.provider === 'spotify' ? 152 : 176);
}

/** How the app brings a slot's page to the front (its tab, the pushed page it is behind); the phone app sets it. */
let revealer: ((slot: HTMLElement) => void) | null = null;
export function setEmbedRevealer(fn: ((slot: HTMLElement) => void) | null) { revealer = fn; }
export function revealEmbedSlot(slot: HTMLElement) { try { revealer?.(slot); } catch { /* the page may have changed under it */ } }

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const IDLE: EmbedState = { slots: [], collapsed: false, stage: null };
export function useEmbedPlayer(): EmbedState {
  return useSyncExternalStore(subscribe, () => state, () => IDLE);
}
export const embedPlayerState = () => state;
