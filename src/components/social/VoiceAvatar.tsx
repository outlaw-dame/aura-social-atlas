import { useState } from 'react';
import type { Voice } from '@/lib/voices';
import { isPublicHttpsUrl } from '@/lib/article-author';
import { avatarUsable, noteFailedAvatar } from '@/lib/avatar-health';

/** A broken creator-directory image is never left as a missing-image icon.
 * Shares the same short negative URL cache as feed avatars, but uses no actor
 * network lookup or account credentials. A new URL renders immediately. */
export function VoiceAvatar({ voice, phone = false }: { voice: Pick<Voice, 'name' | 'avatar'>; phone?: boolean }) {
  const [, update] = useState(0);
  const source = isPublicHttpsUrl(voice.avatar) && avatarUsable(voice.avatar) ? voice.avatar : undefined;
  const initials = voice.name.split(/\s+/).filter(w => /^[A-Z]/.test(w)).slice(0, 2).map(w => w[0]).join('') || voice.name.charAt(0);
  if (source) return <img slot={phone ? 'media' : undefined}
    className={phone ? 'atlas-avatar' : 'size-10 shrink-0 atlas-avatar object-cover ring-1 ring-border'}
    src={source} alt="" width={phone ? 44 : 40} height={phone ? 44 : 40}
    loading="lazy" referrerPolicy="no-referrer" style={phone ? { objectFit: 'cover' } : undefined}
    onError={() => { noteFailedAvatar(source); update(n => n + 1); }} />;
  return <span slot={phone ? 'media' : undefined}
    className={phone ? 'atlas-activity-initial' : 'flex size-10 shrink-0 items-center justify-center atlas-avatar bg-muted font-serif text-sm ring-1 ring-border'}
    aria-hidden="true">{phone ? voice.name.charAt(0) : initials}</span>;
}
