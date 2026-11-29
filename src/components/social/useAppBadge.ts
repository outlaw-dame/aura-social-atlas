import { useEffect } from 'react';
import { setAppBadge } from '@/lib/app-badge';

/** Keeps the app icon's badge on the unread Activity count (useUnreadActivityState), and leaves it alone until known. */
export function useAppBadge({ count, known }: { count: number; known: boolean }) {
  useEffect(() => { if (known) void setAppBadge(count); }, [count, known]);
}
