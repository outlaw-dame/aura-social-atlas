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
import { htmlToRich } from '../rich-text';
import { sameLanguage } from './languages';

const OPTION = z.object({ title: z.string().max(2_000) }).passthrough();
const POLL = z.object({
  id: z.string().max(128),
  options: z.array(OPTION).max(20),
}).passthrough();
const ATTACHMENT = z.object({
  id: z.string().max(128),
  description: z.string().max(4_000).nullish(),
}).passthrough();
export const INSTANCE_TRANSLATION_SCHEMA = z.object({
  content: z.string().min(1).max(20_000),
  spoiler_text: z.string().max(4_000).nullish(),
  language: z.string().max(24).optional(),
  detected_source_language: z.string().max(24).nullish(),
  provider: z.string().max(100).nullish(),
  poll: POLL.nullish(),
  media_attachments: z.array(ATTACHMENT).max(20).optional(),
}).passthrough();

export type InstanceTranslationPatch = Pick<FedizenPost, 'paragraphs'> &
  Partial<Pick<FedizenPost, 'rich' | 'cw' | 'poll' | 'pollState'>>;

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
  if (original.cw && typeof t.spoiler_text === 'string')
    patch.cw = t.spoiler_text.slice(0, 4_000);
  if (original.pollState && t.poll &&
      original.pollState.id === t.poll.id &&
      original.pollState.options.length === t.poll.options.length) {
    patch.pollState = {
      ...original.pollState,
      options: original.pollState.options.map((o, i) => ({ ...o, title: t.poll!.options[i].title })),
    };
    if (original.poll?.length === t.poll.options.length)
      patch.poll = t.poll.options.map(o => o.title);
  }
  return {
    patch,
    ...(t.detected_source_language && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(t.detected_source_language)
      ? { detected: t.detected_source_language } : {}),
    ...(t.provider && /^[\w .+()-]{1,80}$/.test(t.provider) ? { provider: t.provider } : {}),
  };
}
