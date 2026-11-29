import { useRef, type ReactNode } from 'react';
import { openMediaViewer } from '@/lib/media-viewer';
import type { ViewerItem } from '@/lib/post-media';

/**
 * A post's picture that opens the media viewer when tapped (media-viewer.ts), on its own, full screen, with the post's
 * other images a swipe away. Tapping it doesn't open the post. When the post has more than one image, a small count
 * says so. Wraps the picture as each card already draws it.
 */
export function ViewableMedia({ items, children, className = '' }: { items: ViewerItem[]; children: ReactNode; className?: string }) {
  const box = useRef<HTMLButtonElement>(null);
  if (!items.length) return <>{children}</>;
  const label = items.length > 1 ? `View ${items.length} images` : items[0].alt ? `View image: ${items[0].alt}` : 'View image';
  return <button type="button" ref={box} className={`atlas-media-open ${className}`.trim()} aria-label={label} aria-haspopup="dialog"
    onClick={e => {
      e.preventDefault();
      e.stopPropagation();
      void openMediaViewer(items, 0, box.current?.querySelector('img'));
    }}>
    {children}
    {items.length > 1 && <span className="atlas-media-count" aria-hidden="true">
      <svg viewBox="0 0 16 16" width="12" height="12"><rect x="1.5" y="4.5" width="10" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M4.5 2.5h7a2 2 0 0 1 2 2v7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
      {items.length}
    </span>}
  </button>;
}
