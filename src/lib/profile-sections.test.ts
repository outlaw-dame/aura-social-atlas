import { describe, test } from 'node:test';
import { strictEqual } from 'node:assert';
import { activityLabel, DEFAULT_ACTIVITY_FILTER, postHasMedia, profileSections, sectionFromTab, showInActivity } from '../components/social/profile-sections';

describe('Profile tabs', () => {
  test('Activity replaces Posts and Replies; Featured follows it; Groups replaces Liked', () => {
    strictEqual(profileSections.join(','), 'Activity,Featured,Media,Collections,Saved,Groups,Circles');
    strictEqual(sectionFromTab('liked', profileSections), 'Activity');
  });
  test('Activity shows everything by default: posts, quote posts, replies and boosts', () => {
    strictEqual(showInActivity({}, DEFAULT_ACTIVITY_FILTER), true);
    strictEqual(showInActivity({ replyTo: { statusId: 'x' } }, DEFAULT_ACTIVITY_FILTER), true);
    strictEqual(showInActivity({ boostedBy: 'me' }, DEFAULT_ACTIVITY_FILTER), true);
    strictEqual(showInActivity({ replyTo: { statusId: 'x' } }, { replies: false, boosts: true }), false);
    strictEqual(showInActivity({ boostedBy: 'me' }, { replies: true, boosts: false }), false);
    strictEqual(postHasMedia({ media: [{}] }), true);
    strictEqual(postHasMedia({}), false);
  });
  test('old links still open the right tab', () => {
    strictEqual(sectionFromTab('posts', profileSections), 'Activity');
    strictEqual(sectionFromTab('Replies', profileSections), 'Activity');
    strictEqual(sectionFromTab('feeds', profileSections), 'Circles');
    strictEqual(sectionFromTab('lists', profileSections), 'Circles');
    strictEqual(sectionFromTab('featured', profileSections), 'Featured');
    strictEqual(sectionFromTab('nope', profileSections), undefined);
    strictEqual(sectionFromTab(undefined, profileSections), undefined);
  });
  test('Activity says what it is showing', () => {
    strictEqual(activityLabel({ replies: false, boosts: false }), 'posts and quote posts');
    strictEqual(activityLabel({ replies: true, boosts: true }), 'posts, quote posts, replies and boosts');
  });
});
