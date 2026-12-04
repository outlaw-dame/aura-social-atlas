import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

describe('article reader snapshot contract', () => {
  test('renders content and actions from the same currently visible article', () => {
    const source = readFileSync('src/components/social/RecentArticles.tsx', 'utf8');
    expect(source).toContain("a$.moderation === 'ready' ? a$.articles.find(a => a.id === open.id && a.url === open.url)");
    const start = source.indexOf('{active && <div');
    expect(start).toBeGreaterThan(0);
    const reader = source.slice(start);
    expect(reader).not.toMatch(/\bopen\./);
    for (const field of ['title', 'paragraphs', 'authors', 'authorUrl', 'avatar', 'image', 'origin', 'url']) expect(reader).toContain(`active.${field}`);
    expect(reader).toContain('article={active}');
    expect(source).toContain("<OwnerArticleActions key={user?.id ?? 'signed-out'} {...props} />");
    expect(source).toContain('onReply={renderMobileReply ? setMobileReply : setReply}');
    expect(source).toContain('mobileReply && post && renderMobileReply?.(');
    expect(source).toContain('<ReplyComposer aboveArticle post={reply}');
  });
  test('mobile popup hides content when its current moderation snapshot is absent', () => {
    const source = readFileSync('src/components/f7/FedizenMobile.tsx', 'utf8');
    const reader = source.slice(source.indexOf('export function MobileRecentArticles'), source.indexOf('export function MobileFedizenFeed'));
    expect(reader).toContain("a$.moderation === 'ready' ? a$.articles.find(a => a.id === open.id && a.url === open.url)");
    const popup = reader.slice(reader.indexOf('<Popup opened={!!active}'));
    expect(popup).toContain('{active && <Block>');
    expect(popup).not.toMatch(/\bopen(?:\?\.|\.)/);
    expect(popup).toContain('active.paragraphs');
    expect(popup).toContain('active.authors');
    expect(popup).toContain('article={active}');
    expect(popup).toContain('renderMobileReply={(post, close) => <MobileArticleReply');
    expect(source).toContain('<ComposeSheet opened={opened} replyTo={post} onClose={() => setOpened(false)} onClosed={onClosed} />');
    expect(popup).not.toContain('♥ {active.likes}');
  });
});
