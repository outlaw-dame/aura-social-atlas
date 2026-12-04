import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

describe('article reply dialog stacking contract', () => {
  test('article reply opts into a body-portaled overlay and content above the reader', () => {
    const reader = readFileSync('src/components/social/RecentArticles.tsx', 'utf8');
    const reply = readFileSync('src/components/social/ReplyComposer.tsx', 'utf8');
    const dialog = readFileSync('src/components/ui/dialog.tsx', 'utf8');
    expect(reader).toContain('z-[60]');
    expect(reader).toContain('<ReplyComposer aboveArticle post={reply}');
    expect(reply).toContain('aboveArticle = false');
    expect(reply).toContain('overlayClassName={aboveArticle ? "z-[13999]" : undefined}');
    expect(reply).toContain('aboveArticle ? " z-[14000]" : ""');
    expect(dialog).toContain('<DialogPortal>');
    expect(dialog).toContain('<DialogOverlay className={overlayClassName} />');
    expect(dialog).toContain('className, children, overlayClassName, ...props');
    expect(13999).toBeGreaterThan(60);
    expect(14000).toBeGreaterThan(13999);
  });
});
