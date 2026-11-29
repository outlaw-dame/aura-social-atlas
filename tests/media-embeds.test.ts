import { describe, expect, test } from 'bun:test';
import { mediaEmbedFor } from '../src/lib/media-embeds';

const src = (url: string, parent = 'atlas.example') => mediaEmbedFor(url, parent)?.src ?? null;

describe('Media embeds', () => {
  test('YouTube: watch, short links, Shorts, live, start time, playlists, YouTube Music — privacy-enhanced host', () => {
    expect(src('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0');
    expect(src('https://youtu.be/dQw4w9WgXcQ?t=1m30s')).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=90&rel=0');
    expect(src('https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=42')).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=42&rel=0');
    expect(mediaEmbedFor('https://youtube.com/shorts/abcdefghijk')).toMatchObject({ kind: 'video', aspect: 9 / 16 });
    expect(src('https://www.youtube.com/live/abcdefghijk')).toContain('/embed/abcdefghijk');
    expect(src('https://music.youtube.com/watch?v=abcdefghijk')).toContain('/embed/abcdefghijk');
    expect(src('https://www.youtube.com/playlist?list=PL1234567890abcdef')).toBe('https://www.youtube-nocookie.com/embed/videoseries?list=PL1234567890abcdef');
    expect(src('https://www.youtube.com/channel/UC123')).toBeNull();
    expect(src('https://www.youtube.com/watch?v=short')).toBeNull();
  });

  test('Vimeo, Dailymotion and Twitch', () => {
    expect(src('https://vimeo.com/76979871')).toBe('https://player.vimeo.com/video/76979871?dnt=1');
    expect(src('https://vimeo.com/76979871/abc123def0')).toBe('https://player.vimeo.com/video/76979871?dnt=1&h=abc123def0');
    expect(src('https://vimeo.com/channels/staffpicks/76979871')).toContain('/video/76979871');
    expect(src('https://www.dailymotion.com/video/x8abcd1')).toBe('https://www.dailymotion.com/embed/video/x8abcd1');
    expect(src('https://dai.ly/x8abcd1')).toBe('https://www.dailymotion.com/embed/video/x8abcd1');
    expect(src('https://www.twitch.tv/somechannel')).toBe('https://player.twitch.tv/?channel=somechannel&parent=atlas.example&autoplay=false');
    expect(src('https://www.twitch.tv/videos/123456789')).toBe('https://player.twitch.tv/?video=v123456789&parent=atlas.example&autoplay=false');
    expect(src('https://clips.twitch.tv/FunnyClipName-abc')).toBe('https://clips.twitch.tv/embed?clip=FunnyClipName-abc&parent=atlas.example');
    // Twitch won't play without the embedding host, so without one it stays a link.
    expect(src('https://www.twitch.tv/somechannel', '')).toBeNull();
  });

  test('Spotify at its own embed heights', () => {
    expect(mediaEmbedFor('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC')).toMatchObject({ src: 'https://open.spotify.com/embed/track/4uLU6hMCjMI75M1A2tKUQC', kind: 'audio', height: 152 });
    expect(mediaEmbedFor('https://open.spotify.com/intl-de/album/1DFixLWuPkv3KT3TnV35m3?si=x')).toMatchObject({ src: 'https://open.spotify.com/embed/album/1DFixLWuPkv3KT3TnV35m3', height: 352 });
    expect(mediaEmbedFor('https://open.spotify.com/episode/7makk4oTQel546B0PZlDM5')?.height).toBe(152);
    expect(src('https://open.spotify.com/user/someone')).toBeNull();
  });

  test('Apple Music and Apple Podcasts on their embed hosts', () => {
    expect(mediaEmbedFor('https://music.apple.com/us/album/magical-mystery-tour/1441163490')).toMatchObject({ src: 'https://embed.music.apple.com/us/album/magical-mystery-tour/1441163490', height: 450 });
    expect(mediaEmbedFor('https://music.apple.com/us/album/magical-mystery-tour/1441163490?i=1441164359')).toMatchObject({ src: 'https://embed.music.apple.com/us/album/magical-mystery-tour/1441163490?i=1441164359', height: 175 });
    expect(src('https://music.apple.com/gb/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb')).toBe('https://embed.music.apple.com/gb/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb');
    expect(mediaEmbedFor('https://podcasts.apple.com/us/podcast/the-daily/id1200361736?i=1000600000000')).toMatchObject({ provider: 'apple-podcasts', height: 175 });
    expect(src('https://music.apple.com/us/artist/the-beatles/136975')).toBeNull();
  });

  test('TIDAL, Amazon Music, SoundCloud and Deezer', () => {
    expect(mediaEmbedFor('https://tidal.com/browse/track/64978614')).toMatchObject({ src: 'https://embed.tidal.com/tracks/64978614', height: 120 });
    expect(src('https://tidal.com/album/75413011/u')).toBe('https://embed.tidal.com/albums/75413011');
    expect(mediaEmbedFor('https://tidal.com/browse/video/12345678')).toMatchObject({ src: 'https://embed.tidal.com/videos/12345678', kind: 'video' });
    expect(src('https://music.amazon.com/albums/B0B5YPC2G8')).toBe('https://music.amazon.com/embed/B0B5YPC2G8/');
    expect(src('https://music.amazon.co.uk/albums/B0B5YPC2G8?trackAsin=B0B5YQ8XYZ')).toBe('https://music.amazon.com/embed/B0B5YQ8XYZ/');
    expect(mediaEmbedFor('https://soundcloud.com/forss/flickermood')).toMatchObject({ provider: 'soundcloud', height: 166 });
    expect(src('https://soundcloud.com/forss/flickermood')).toBe('https://w.soundcloud.com/player/?url=https%3A%2F%2Fsoundcloud.com%2Fforss%2Fflickermood&visual=false&show_comments=false&hide_related=true');
    expect(mediaEmbedFor('https://soundcloud.com/forss/sets/soulhack')?.height).toBe(450);
    expect(src('https://soundcloud.com/discover/sets/x')).toBeNull();
    expect(src('https://www.deezer.com/en/track/3135556')).toBe('https://widget.deezer.com/widget/auto/track/3135556?tracklist=false');
  });

  test('anything else, and look-alike or tricky addresses, stay links', () => {
    for (const url of [
      'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ', 'https://evil.example/?u=https://youtu.be/dQw4w9WgXcQ',
      'https://user:pass@youtube.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com:8443/watch?v=dQw4w9WgXcQ',
      'javascript:alert(1)//youtube.com/watch?v=dQw4w9WgXcQ', 'https://open.spotify.com/track/../../evil',
      'https://example.org/article', 'not a url', '',
    ]) expect(mediaEmbedFor(url, 'atlas.example')).toBeNull();
    // Ids never carry anything but their own characters into the player address.
    expect(src('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL%22onload%3D1')).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0');
    expect(src('https://www.twitch.tv/somechannel', 'evil.example"><x')).toBeNull();
  });

  test('every player is sandboxed without top navigation', () => {
    for (const url of ['https://youtu.be/dQw4w9WgXcQ', 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC', 'https://music.apple.com/us/album/x/1441163490', 'https://tidal.com/track/64978614']) {
      const e = mediaEmbedFor(url, 'atlas.example')!;
      expect(e.sandbox).toContain('allow-scripts');
      expect(e.sandbox).not.toContain('allow-top-navigation');
      expect(new URL(e.src).protocol).toBe('https:');
    }
  });
});
