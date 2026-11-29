/** Shared UI formatting for public creator counts. Unknown counts stay unknown. */
export const compactCount = (n?: number) => n == null ? null : new Intl.NumberFormat(undefined, { notation: 'compact' }).format(n);
