/**
 * Links Atlas can play in place through the service's own embedded player: YouTube (and YouTube Music), Vimeo,
 * Dailymotion, Twitch, Spotify, Apple Music, Apple Podcasts, TIDAL, Amazon Music, SoundCloud and Deezer.
 *
 * Only these addresses are understood, each by an exact host and path; the player address is BUILT here from the
 * ids read out of the link (never taken from a preview, a page or an oEmbed answer), so a post can't make Atlas frame
 * anything else. Players are each service's documented embed:
 *   YouTube      www.youtube-nocookie.com/embed/:id (privacy-enhanced mode; needs the page's origin as referrer)
 *   Vimeo        player.vimeo.com/video/:id?dnt=1 (+ h= for unlisted videos)
 *   Dailymotion  www.dailymotion.com/embed/video/:id
 *   Twitch       player.twitch.tv/?channel|video=…&parent=<Atlas's host>, clips.twitch.tv/embed?clip=…&parent=…
 *   Spotify      open.spotify.com/embed/:type/:id (152 px for a track or episode, 352 for the rest, as its oEmbed)
 *   Apple Music  embed.music.apple.com/<same path> (175 px for one song, 450 for albums and playlists)
 *   Apple Podcasts embed.podcasts.apple.com/<same path>
 *   TIDAL        embed.tidal.com/:types/:id (120 px for a track, as TIDAL's oEmbed)
 *   Amazon Music embed: music.amazon.com/embed/:asin/ (plays previews unless the listener is signed in to Amazon)
 *   SoundCloud   w.soundcloud.com/player/?url=<the track or set>
 *   Deezer       widget.deezer.com/widget/auto/:type/:id
 *
 * Nothing loads until the reader taps Play (MediaEmbed), so reading a feed never contacts these services.
 */

export type EmbedProvider =
  | 'youtube' | 'vimeo' | 'dailymotion' | 'twitch' | 'spotify' | 'apple-music' | 'apple-podcasts'
  | 'tidal' | 'amazon-music' | 'soundcloud' | 'deezer';

export type MediaEmbed = {
  provider: EmbedProvider;
  /** The service's name as people know it. */
  name: string;
  /** The player address, built from the link's ids. */
  src: string;
  kind: 'video' | 'audio';
  /** Video: width ÷ height. Audio: a fixed height in CSS pixels. */
  aspect?: number;
  height?: number;
  /** iframe `allow` (Permissions Policy) and `sandbox`, per the service's own embed code. */
  allow: string;
  sandbox: string;
};

const NAMES: Record<EmbedProvider, string> = {
  youtube: 'YouTube', vimeo: 'Vimeo', dailymotion: 'Dailymotion', twitch: 'Twitch', spotify: 'Spotify',
  'apple-music': 'Apple Music', 'apple-podcasts': 'Apple Podcasts', tidal: 'TIDAL', 'amazon-music': 'Amazon Music',
  soundcloud: 'SoundCloud', deezer: 'Deezer',
};

const VIDEO_ALLOW = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
const AUDIO_ALLOW = 'autoplay; encrypted-media; clipboard-write';
/** Scripts and their own storage (cross-origin, so it's the service's, not Atlas's), popups to open the service.
 *  Never top navigation: a player can't take the reader away from Atlas. */
const SANDBOX = 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation';
/** Apple's and TIDAL's own embed code also allow forms (sign-in) and, Apple's, storage access after a tap. */
const SANDBOX_SIGNIN = `${SANDBOX} allow-forms allow-storage-access-by-user-activation`;

const video = (provider: EmbedProvider, src: string, aspect = 16 / 9): MediaEmbed =>
  ({ provider, name: NAMES[provider], src, kind: 'video', aspect, allow: VIDEO_ALLOW, sandbox: SANDBOX });
const audio = (provider: EmbedProvider, src: string, height: number, sandbox = SANDBOX): MediaEmbed =>
  ({ provider, name: NAMES[provider], src, kind: 'audio', height, allow: AUDIO_ALLOW, sandbox });

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const okId = (v: string | null | undefined): v is string => !!v && ID.test(v);
/** YouTube's ?t= / &start=: seconds, or 1h2m3s. */
function startSeconds(v: string | null): number | undefined {
  if (!v) return undefined;
  if (/^\d{1,6}s?$/.test(v)) return parseInt(v, 10);
  const m = /^(?:(\d{1,2})h)?(?:(\d{1,3})m)?(?:(\d{1,5})s)?$/.exec(v);
  if (!m || !(m[1] || m[2] || m[3])) return undefined;
  return (+(m[1] ?? 0)) * 3600 + (+(m[2] ?? 0)) * 60 + (+(m[3] ?? 0));
}

function youtube(u: URL, host: string): MediaEmbed | null {
  let id: string | null = null;
  let short = false;
  if (host === 'youtu.be') id = u.pathname.split('/')[1] ?? null;
  else if (['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch') id = u.searchParams.get('v');
    else if (['embed', 'live', 'v'].includes(parts[0] ?? '') && parts[1] !== 'videoseries') id = parts[1] ?? null;
    else if (parts[0] === 'shorts') { id = parts[1] ?? null; short = true; }
    else if (parts[0] === 'playlist') {
      const list = u.searchParams.get('list');
      return okId(list) ? video('youtube', `https://www.youtube-nocookie.com/embed/videoseries?list=${list}`) : null;
    }
  }
  if (!okId(id) || id.length !== 11) return null;
  const q = new URLSearchParams();
  const start = startSeconds(u.searchParams.get('t') ?? u.searchParams.get('start'));
  if (start) q.set('start', String(start));
  const list = u.searchParams.get('list');
  if (okId(list)) q.set('list', list);
  q.set('rel', '0');
  return video('youtube', `https://www.youtube-nocookie.com/embed/${id}?${q}`, short ? 9 / 16 : 16 / 9);
}

function vimeo(u: URL, host: string): MediaEmbed | null {
  const parts = u.pathname.split('/').filter(Boolean);
  let id: string | undefined, hash: string | null | undefined;
  if (host === 'player.vimeo.com' && parts[0] === 'video') { id = parts[1]; hash = u.searchParams.get('h'); }
  else if (host === 'vimeo.com') {
    // vimeo.com/:id, vimeo.com/:id/:hash (unlisted), vimeo.com/channels/:name/:id, vimeo.com/groups/:g/videos/:id
    const at = parts.findIndex(p => /^\d{3,12}$/.test(p));
    if (at >= 0) { id = parts[at]; const next = parts[at + 1]; hash = next && /^[0-9a-f]{6,20}$/.test(next) ? next : u.searchParams.get('h'); }
  }
  if (!id || !/^\d{3,12}$/.test(id)) return null;
  const q = new URLSearchParams({ dnt: '1' });
  if (hash && /^[0-9a-f]{6,20}$/.test(hash)) q.set('h', hash);
  return video('vimeo', `https://player.vimeo.com/video/${id}?${q}`);
}

function dailymotion(u: URL, host: string): MediaEmbed | null {
  let id: string | undefined;
  if (host === 'dai.ly') id = u.pathname.split('/')[1];
  else if (host === 'dailymotion.com') { const m = /^\/(?:embed\/)?video\/([A-Za-z0-9]{5,12})/.exec(u.pathname); id = m?.[1]; }
  return id && /^[A-Za-z0-9]{5,12}$/.test(id) ? video('dailymotion', `https://www.dailymotion.com/embed/video/${id}`) : null;
}

function twitch(u: URL, host: string, parent: string): MediaEmbed | null {
  if (!parent) return null; // Twitch refuses to play without the embedding site's host
  const parts = u.pathname.split('/').filter(Boolean);
  if (host === 'clips.twitch.tv' && okId(parts[0])) return video('twitch', `https://clips.twitch.tv/embed?clip=${parts[0]}&parent=${parent}`);
  if (host !== 'twitch.tv' && host !== 'm.twitch.tv') return null;
  if (parts[0] === 'videos' && /^\d{4,15}$/.test(parts[1] ?? '')) return video('twitch', `https://player.twitch.tv/?video=v${parts[1]}&parent=${parent}&autoplay=false`);
  if (parts[1] === 'clip' && okId(parts[2])) return video('twitch', `https://clips.twitch.tv/embed?clip=${parts[2]}&parent=${parent}`);
  if (parts.length === 1 && /^[A-Za-z0-9_]{3,25}$/.test(parts[0])) return video('twitch', `https://player.twitch.tv/?channel=${parts[0]}&parent=${parent}&autoplay=false`);
  return null;
}

function spotify(u: URL): MediaEmbed | null {
  // open.spotify.com/(intl-xx/)?(embed/)?:type/:id
  const m = /^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(?:embed\/)?(track|album|playlist|episode|show|artist)\/([A-Za-z0-9]{22})\/?$/.exec(u.pathname);
  if (!m) return null;
  const small = m[1] === 'track' || m[1] === 'episode';
  return audio('spotify', `https://open.spotify.com/embed/${m[1]}/${m[2]}`, small ? 152 : 352);
}

function apple(u: URL, host: string): MediaEmbed | null {
  const podcasts = host === 'podcasts.apple.com' || host === 'embed.podcasts.apple.com';
  // music.apple.com/:cc/(album|playlist|song|music-video|station|artist)/:slug?/:id(?i=:track)
  const m = podcasts
    ? /^\/([a-z]{2})\/podcast\/(?:[^/]{1,200}\/)?(id\d{4,15})\/?$/.exec(u.pathname)
    : /^\/([a-z]{2})\/(album|playlist|song|music-video|station)\/(?:[^/]{1,200}\/)?((?:pl\.|ra\.)?[A-Za-z0-9.-]{4,64})\/?$/.exec(u.pathname);
  if (!m) return null;
  const track = u.searchParams.get('i');
  const one = !!track && /^\d{4,15}$/.test(track);
  if (podcasts) {
    return audio('apple-podcasts', `https://embed.podcasts.apple.com${u.pathname}${one ? `?i=${track}` : ''}`, one ? 175 : 450, SANDBOX_SIGNIN);
  }
  // The same path on Apple's embed host (the slug included, as Apple's own embed code has it; URL has escaped it).
  const type = m[2];
  if (type === 'music-video') return { ...video('apple-music', `https://embed.music.apple.com${u.pathname}`), sandbox: SANDBOX_SIGNIN };
  const single = type === 'song' || one;
  return audio('apple-music', `https://embed.music.apple.com${u.pathname}${one ? `?i=${track}` : ''}`, single ? 175 : 450, SANDBOX_SIGNIN);
}

function tidal(u: URL): MediaEmbed | null {
  // tidal.com/(browse/)?(track|album|playlist|video)/:id(/u)?
  const m = /^\/(?:browse\/)?(track|album|playlist|video|mix)\/([A-Za-z0-9-]{4,64})(?:\/u)?\/?$/.exec(u.pathname);
  if (!m) return null;
  const [, type, id] = m;
  if (type === 'video') return { ...video('tidal', `https://embed.tidal.com/videos/${id}`), sandbox: SANDBOX_SIGNIN };
  return audio('tidal', `https://embed.tidal.com/${type}s/${id}`, type === 'track' ? 120 : 300, SANDBOX_SIGNIN);
}

function amazon(u: URL): MediaEmbed | null {
  // music.amazon.<tld>/(albums|tracks|playlists|user-playlists)/:asin
  const m = /^\/(albums|tracks|playlists|user-playlists|podcasts)\/([A-Za-z0-9]{8,40})\/?/.exec(u.pathname);
  if (!m) return null;
  const track = u.searchParams.get('trackAsin');
  const id = track && /^[A-Z0-9]{10}$/.test(track) ? track : m[2];
  const single = m[1] === 'tracks' || id === track;
  return audio('amazon-music', `https://music.amazon.com/embed/${id}/`, single ? 250 : 550);
}

function soundcloud(u: URL, host: string): MediaEmbed | null {
  if (host !== 'soundcloud.com' && host !== 'm.soundcloud.com') return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length < 2 || parts.length > 3 || !parts.every(p => /^[A-Za-z0-9_-]{1,100}$/.test(p))) return null;
  if (['discover', 'search', 'you', 'stream', 'upload', 'pages'].includes(parts[0])) return null;
  const set = parts[1] === 'sets' && parts.length === 3;
  if (parts.length === 3 && !set) return null;
  const track = `https://soundcloud.com/${parts.join('/')}`;
  const q = new URLSearchParams({ url: track, visual: 'false', show_comments: 'false', hide_related: 'true' });
  return audio('soundcloud', `https://w.soundcloud.com/player/?${q}`, set ? 450 : 166);
}

function deezer(u: URL): MediaEmbed | null {
  const m = /^\/(?:[a-z]{2}\/)?(track|album|playlist|episode|show)\/(\d{1,15})\/?$/.exec(u.pathname);
  if (!m) return null;
  const single = m[1] === 'track' || m[1] === 'episode';
  return audio('deezer', `https://widget.deezer.com/widget/auto/${m[1]}/${m[2]}?tracklist=${single ? 'false' : 'true'}`, single ? 150 : 380);
}

/**
 * The player for a link, or null when Atlas doesn't know the service or the address isn't one of its media pages.
 * `parent` is Atlas's own host (Twitch requires it); without one, Twitch links stay links.
 */
export function mediaEmbedFor(url: string | undefined, parent = ''): MediaEmbed | null {
  if (!url || url.length > 2048) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || (u.port && u.port !== '443' && u.port !== '80')) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const safeParent = /^[a-z0-9.-]{1,253}$/.test(parent) ? parent : '';
  if (host === 'youtu.be' || host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') return youtube(u, host);
  if (host === 'vimeo.com' || host === 'player.vimeo.com') return vimeo(u, host);
  if (host === 'dailymotion.com' || host === 'dai.ly') return dailymotion(u, host);
  if (host === 'twitch.tv' || host === 'm.twitch.tv' || host === 'clips.twitch.tv') return twitch(u, host, safeParent);
  if (host === 'open.spotify.com') return spotify(u);
  if (host === 'music.apple.com' || host === 'embed.music.apple.com' || host === 'podcasts.apple.com' || host === 'embed.podcasts.apple.com') return apple(u, host);
  if (host === 'tidal.com' || host === 'listen.tidal.com') return tidal(u);
  if (/^music\.amazon\.(com|ca|co\.uk|de|fr|it|es|co\.jp|in|com\.au|com\.mx|com\.br)$/.test(host)) return amazon(u);
  if (host === 'soundcloud.com' || host === 'm.soundcloud.com') return soundcloud(u, host);
  if (host === 'deezer.com') return deezer(u);
  return null;
}
