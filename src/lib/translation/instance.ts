/** Mastodon's documented Translation entity, mapped into Atlas' closed post model.
 * This module never renders returned HTML directly and never changes the post
 * identity, audience, links, authorship or original status metadata.
 *
 * The connected instance may use DeepL, LibreTranslate or another backend.
 * Selecting it is an explicit service choice, NOT on-device processing.
 */
import { z } from 'zod';
import type { FedizenPost } from '../fedizen-feed';
import { htmlToParagraphs } from '../spotlight';
import { htmlToRich, type RichBlock, type RichInline } from '../rich-text';
import { sameLanguage } from './languages';
import { POST_HTTP_URL_RE, trimPostUrl } from '../post-url';

// The canonical Translation entity serializes IDs as strings. The official
// translate-method examples also show small numeric IDs and a one-element
// poll array; normalize both without lossy >2^53 number coercion.
const PROVIDER_ID = z.union([
  z.string().min(1).max(128),
  z.number().int().refine(Number.isSafeInteger, 'Unsafe provider identifier'),
]).transform(value => String(value));
const OPTION = z.object({ title: z.string().max(2_000) }).passthrough();
const POLL = z.object({
  id: PROVIDER_ID,
  options: z.array(OPTION).max(20),
}).passthrough();
const ATTACHMENT = z.object({
  id: PROVIDER_ID,
  description: z.string().max(4_000).nullish(),
}).passthrough();
export const INSTANCE_TRANSLATION_SCHEMA = z.object({
  content: z.string().min(1).max(20_000),
  spoiler_text: z.string().max(4_000).nullish(),
  language: z.string().max(24).optional(),
  detected_source_language: z.string().max(24).nullish(),
  provider: z.string().max(100).nullish(),
  poll: z.union([POLL, z.array(POLL).length(1)]).nullish(),
  media_attachments: z.array(ATTACHMENT).max(20).optional(),
}).passthrough();

export type InstanceTranslationPatch = Pick<FedizenPost, 'paragraphs'> &
  Partial<Pick<FedizenPost, 'rich' | 'cw' | 'longform' | 'poll' | 'pollState'>>;

/** The UI auto-linkifies plaintext URLs, in addition to rich link hrefs.
 * Never let a translator turn any author's link into a new destination.
 * Reject rather than guess how reordered or invented URLs map to the source.
 * Bound traversals to the provider's existing 20k response limit and Atlas'
 * already bounded rich model (rich-text.ts).
 */
function normalizedUrl(v: string): string | null {
  try {
    const u = new URL(v);
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : null;
  } catch { return null; }
}
function textUrls(v: string): string[] {
  const out: string[] = [];
  for (const m of v.matchAll(POST_HTTP_URL_RE)) {
    const u = normalizedUrl(trimPostUrl(m[0]));
    if (u) out.push(u);
  }
  return out;
}
function richUrls(blocks: RichBlock[]): string[] {
  const result: string[] = [];
  const inline = (nodes: RichInline[]) => {
    for (const node of nodes) {
      if (node.t === 'link') {
        // URL destinations may be present only in rich, not in paragraphs.
        const u = normalizedUrl(node.href);
        if (u) result.push(u);
      }
      if (node.t === 'text') result.push(...textUrls(node.v));
      if ('c' in node) inline(node.c);
    }
  };
  const walk = (bs: RichBlock[]) => {
    for (const b of bs) {
      if (b.t === 'p') inline(b.c);
      else if (b.t === 'quote' || b.t === 'center') walk(b.c);
      else if (b.t === 'list') for (const items of b.items) walk(items);
      else if (b.t === 'pre') result.push(...textUrls(b.v));
    }
  };
  walk(blocks);
  return result;
}
/** Preserve the tokens that the client turns into navigation, special
 * rendering or immutable author-supplied code. Translator providers may
 * rewrite words, but they must not invent hashtags, redirect mentions,
 * replace shortcode emoji, alter timestamps, or change source code.
 *
 * Compare multisets, not just sets: a translator removing one of two
 * references must not pass because the other reference survived.
 */
function protectedTextTokens(post: FedizenPost): string[] {
  const rendered = [
    ...post.paragraphs,
    post.cw ?? '',
    post.longform?.title ?? '',
    post.longform?.lede ?? '',
    ...(post.pollState?.options.map(o => o.title) ?? post.poll ?? []),
  ].join('\n').replace(POST_HTTP_URL_RE, ' ');
  const tokens: string[] = [];
  const patterns: { kind: string; re: RegExp; fold: boolean }[] = [
    { kind: 'tag', re: /#[\p{L}\p{N}_]+/gu, fold: true },
    { kind: 'mention', re: /@[\w.~+-]+(?:@[\w.-]+)?/g, fold: true },
    { kind: 'emoji', re: /:[A-Za-z0-9_+-]{1,64}:/g, fold: false },
  ];
  for (const { kind, re, fold } of patterns)
    for (const m of rendered.matchAll(re))
      tokens.push(kind + ':' + (fold ? m[0].toLowerCase() : m[0]));
  return tokens;
}
function protectedRichTokens(blocks: RichBlock[]): string[] {
  const tokens: string[] = [];
  const visitInline = (items: RichInline[]) => {
    for (const item of items) {
      if (item.t === 'code') tokens.push('inline-code:' + item.v);
      if (item.t === 'emoji') tokens.push('emoji-node:' + item.name);
      if (item.t === 'time') tokens.push('time:' + item.iso);
      if (item.t === 'fn') tokens.push('mfm:' + item.name + ':' + JSON.stringify(item.args));
      if ('c' in item) visitInline(item.c);
    }
  };
  const visitBlocks = (items: RichBlock[]) => {
    for (const item of items) {
      if (item.t === 'p') visitInline(item.c);
      else if (item.t === 'pre' || item.t === 'math')
        tokens.push(item.t + ':' + item.v);
      else if (item.t === 'quote' || item.t === 'center') visitBlocks(item.c);
      else if (item.t === 'list') for (const row of item.items) visitBlocks(row);
    }
  };
  visitBlocks(blocks);
  return tokens;
}
function preservedProtectedTokens(original: FedizenPost, translated: InstanceTranslationPatch): boolean {
  const rendered: FedizenPost = { ...original, ...translated, rich: translated.rich };
  const a = [
    ...protectedTextTokens(original),
    ...protectedRichTokens(original.rich ?? []),
  ].sort();
  const b = [
    ...protectedTextTokens(rendered),
    ...protectedRichTokens(translated.rich ?? []),
  ].sort();
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function onlyOriginalLinks(original: FedizenPost, translated: InstanceTranslationPatch): boolean {
  const originalUrls = new Set([
    ...original.paragraphs.flatMap(textUrls),
    ...richUrls(original.rich ?? []),
    ...textUrls(original.cw ?? ''),
    ...textUrls(original.longform?.lede ?? ''),
    ...(original.poll ?? []).flatMap(textUrls),
  ]);
  const incoming = [
    ...translated.paragraphs.flatMap(textUrls),
    ...richUrls(translated.rich ?? []),
    ...textUrls(translated.cw ?? ''),
    ...textUrls(translated.longform?.lede ?? ''),
    ...(translated.poll ?? []).flatMap(textUrls),
  ];
  return incoming.every(url => originalUrls.has(url));
}

/** Only a successful, bounded response with real words can become a shown translation.
 * A missing/mismatched poll is not re-associated with the wrong options.
 * Attachment descriptions remain original until provider attachment IDs can
 * be mapped to the original model: Atlas currently stores their order only. */
export function instanceTranslationPatch(
  original: FedizenPost,
  payload: unknown,
  requestedTarget?: string,
): { patch: InstanceTranslationPatch; detected?: string; provider?: string } | null {
  const parsed = INSTANCE_TRANSLATION_SCHEMA.safeParse(payload);
  if (!parsed.success) return null;
  const t = parsed.data;
  // A provider is permitted to reject unsupported language pairs, but not
  // to silently return a different target language than the reader chose.
  if (requestedTarget && t.language && !sameLanguage(requestedTarget, t.language)) return null;
  const paragraphs = htmlToParagraphs(t.content);
  if (!paragraphs.some(p => /\p{L}/u.test(p))) return null;
  const patch: InstanceTranslationPatch = {
    paragraphs,
    rich: htmlToRich(t.content),
  };
  if (typeof t.spoiler_text === 'string') {
    if (original.longform) {
      // Article summaries are normalized as a standfirst, not a CW.
      patch.longform = { ...original.longform, lede: t.spoiler_text.slice(0, 4_000) };
    } else if (original.cw) {
      patch.cw = t.spoiler_text.slice(0, 4_000);
    }
  }
  const translatedPoll = Array.isArray(t.poll) ? t.poll[0] : t.poll;
  if (original.pollState && translatedPoll &&
      original.pollState.id === translatedPoll.id &&
      original.pollState.options.length === translatedPoll.options.length) {
    patch.pollState = {
      ...original.pollState,
      options: original.pollState.options.map((o, i) => ({ ...o, title: translatedPoll.options[i].title })),
    };
    if (original.poll?.length === translatedPoll.options.length)
      patch.poll = translatedPoll.options.map(o => o.title);
  }
  if (!onlyOriginalLinks(original, patch) || !preservedProtectedTokens(original, patch)) return null;
  return {
    patch,
    ...(t.detected_source_language && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(t.detected_source_language)
      ? { detected: t.detected_source_language } : {}),
    ...(t.provider && /^[\w .+()-]{1,80}$/.test(t.provider) ? { provider: t.provider } : {}),
  };
}
