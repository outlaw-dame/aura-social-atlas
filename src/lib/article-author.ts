/**
 * Fediverse author attribution for articles — browser-safe parsing and trust rules.
 *
 * Mastodon credits a link's author only through the page's `fediverse:creator` meta tag, and only when
 * that account lists the page's domain in `attributionDomains`. Articles published natively over
 * ActivityPub (Ghost, WordPress's ActivityPub plugin, WriteFreely, Bonfire…) already name their author in
 * the object's `attributedTo`, but Mastodon's link previews never read it. Atlas does:
 *
 *   1. the article's own ActivityPub object (content negotiation, or <link rel="alternate"
 *      type="application/activity+json">) → `attributedTo` → actor;
 *   2. otherwise `fediverse:creator` → WebFinger → actor;
 *   3. otherwise the plain byline.
 *
 * Trust rule (both paths): an actor is credited only if it lives on the article's own host, or lists the
 * article's domain in `attributionDomains` — so a page can't claim someone else's account.
 *
 * The network side (safe fetching, caching) is in article-author.server.ts.
 */

export type AttributionSource =
  | "mastodon"
  | "activitypub"
  | "fediverse-creator"
  | "author-link"
  | "fedizen";
/** How each author was verified, in plain words for the reader. */
export const ATTRIBUTION_NOTE: Record<AttributionSource, string> = {
  mastodon: "Credited by Mastodon from the publisher’s page",
  activitypub: "From the article’s own ActivityPub record",
  "fediverse-creator": "Confirmed by the author’s fediverse profile",
  "author-link": "The publisher’s author page is their fediverse account",
  fedizen: "Published on Fedizen",
};

export type FediAuthor = {
  name: string;
  /** Full handle, e.g. "@jane@example.social". */
  acct: string;
  /** Profile page on their own server (the actor's `url`, else its id). */
  url: string;
  /** The ActivityPub actor id, so Atlas can open the account itself. Older cached entries may lack it. */
  actor?: string;
  avatar?: string;
  /** How the authorship was established — shown to readers. */
  verifiedBy: AttributionSource;
  /** What was linked, when it isn't an ordinary article: a podcast episode (credited to its podcast), a podcast
   *  itself, or an account's own page. */
  work?: CreditedWork;
};
export type CreditedWork = "episode" | "podcast" | "account";

/** The eyebrow on a creator tag. */
export const CREDIT_LABEL: Record<CreditedWork | "article", string> = {
  article: "More from",
  episode: "More from the podcast",
  podcast: "Podcast",
  account: "Account",
};

/** How a credit was verified, worded for what was linked. */
export function attributionNote(a: Pick<FediAuthor, "verifiedBy" | "work">): string {
  if (a.verifiedBy === "activitypub" && a.work === "episode") return "From the episode’s own ActivityPub record";
  if (a.verifiedBy === "activitypub" && (a.work === "podcast" || a.work === "account"))
    return "The link is this account’s own page";
  return ATTRIBUTION_NOTE[a.verifiedBy];
}

export const MAX_AUTHORS = 3;

const BLOCKED_HOST =
  /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|corp|test|invalid|example)$/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Only public https URLs on a named host: no IP literals, credentials, odd ports or internal names. */
export function isPublicHttpsUrl(raw: string | undefined | null): raw is string {
  if (!raw || raw.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  if (u.port && u.port !== "443") return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || host.startsWith("[") || IPV4.test(host) || BLOCKED_HOST.test(host))
    return false;
  return true;
}

const v4ToInt = (ip: string) => ip.split(".").reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
const V4_BLOCKED: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/** True only for globally routable unicast addresses (IPv4, or IPv6 in 2000::/3 minus special blocks). */
export function isPublicIp(ip: string): boolean {
  const v = ip.trim().toLowerCase();
  if (IPV4.test(v)) {
    if (v.split(".").some((o) => Number(o) > 255)) return false;
    const n = v4ToInt(v);
    return !V4_BLOCKED.some(([base, bits]) => n >>> (32 - bits) === v4ToInt(base) >>> (32 - bits));
  }
  if (!v.includes(":")) return false;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(v);
  if (mapped) return isPublicIp(mapped[1]);
  const first = parseInt(v.split(":")[0] || "0", 16);
  if (Number.isNaN(first) || (first & 0xe000) !== 0x2000) return false; // not 2000::/3
  if (first === 0x2002) return false; // 6to4
  if (/^2001:0?db8:/.test(v)) return false; // documentation
  if (/^2001:0{0,4}:/.test(v) || v.startsWith("2001::")) return false; // Teredo
  return true;
}

export const normalizeHost = (host: string) =>
  host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^www\./, "");

/** A domain listed in attributionDomains covers itself and its subdomains (as Mastodon does). */
export function domainCovers(domain: string, host: string): boolean {
  const d = normalizeHost(
    String(domain)
      .replace(/^https?:\/\//i, "")
      .split("/")[0],
  );
  const h = normalizeHost(host);
  return !!d && (h === d || h.endsWith(`.${d}`));
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v == null ? [] : [v]);

// PodcastEpisode: Castopod serves each episode as this type (Podcast Index ActivityPub draft), attributed to the
// podcast's actor.
const ARTICLE_TYPES = new Set([
  "Article",
  "Note",
  "Page",
  "Document",
  "Video",
  "Audio",
  "Event",
  "PodcastEpisode",
]);
// "Podcast": what Castopod answers to application/podcast-activity+json (its plain ActivityPub actor is a Person).
const ACTOR_TYPES = new Set(["Person", "Organization", "Service", "Group", "Application", "Podcast"]);
const typesOf = (o: Json) => list(o.type).filter((t): t is string => typeof t === "string");

export function isPodcastEpisode(o: unknown): boolean {
  return isObj(o) && typesOf(o).includes("PodcastEpisode");
}

export function isArticleObject(o: unknown): o is Json {
  return isObj(o) && typesOf(o).some((t) => ARTICLE_TYPES.has(t)) && o.attributedTo != null;
}

/** attributedTo may be a URL, an embedded actor, or a list of either. Returns actor ids only: an embedded
 *  actor is publisher-supplied, so it is always re-fetched from its own server before it is trusted. */
export function attributedActors(article: Json): string[] {
  return list(article.attributedTo)
    .map((a) => (typeof a === "string" ? a : isObj(a) ? str(a.id) : undefined))
    .filter((a): a is string => isPublicHttpsUrl(a))
    .slice(0, MAX_AUTHORS);
}

export function isActor(o: unknown): o is Json {
  return isObj(o) && typesOf(o).some((t) => ACTOR_TYPES.has(t)) && isPublicHttpsUrl(str(o.id));
}

/** Domains the actor lets credit them (Mastodon's toot:attributionDomains; string or array). */
export function attributionDomains(actor: Json): string[] {
  return list(actor.attributionDomains ?? actor["toot:attributionDomains"])
    .filter((d): d is string => typeof d === "string")
    .slice(0, 100);
}

/** The trust rule: same host as the article, or the article's domain is in the actor's attributionDomains. */
export function actorMayClaim(actor: Json, articleUrl: string): boolean {
  const id = str(actor.id);
  if (!id || !isPublicHttpsUrl(id) || !isPublicHttpsUrl(articleUrl)) return false;
  const articleHost = new URL(articleUrl).hostname;
  if (normalizeHost(new URL(id).hostname) === normalizeHost(articleHost)) return true;
  return attributionDomains(actor).some((d) => domainCovers(d, articleHost));
}

/** Control characters, zero-width marks and bidi overrides/isolates (U+200B–200F, 202A–202E, 2066–2069)
 *  can make a remote display name lie about itself; drop them. */
const isUnsafeChar = (c: number) =>
  c <= 0x1f ||
  c === 0x7f ||
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069);

const clean = (s: string, max: number) =>
  Array.from(s)
    .filter((ch) => !isUnsafeChar(ch.codePointAt(0) ?? 0))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

function linkHref(v: unknown): string | undefined {
  for (const x of list(v)) {
    const href = typeof x === "string" ? x : isObj(x) ? (str(x.href) ?? str(x.url)) : undefined;
    if (isPublicHttpsUrl(href)) return href;
  }
  return undefined;
}

/**
 * An ActivityStreams icon/image can be a URL, an Image with url, or a
 * Link object with href. Lemmy actors use both Image.url and Link.href.
 * Prefer the first valid public HTTPS link instead of a broken first item.
 * This only identifies a browser image URL; server-side fetches must still
 * use the guarded DNS/redirect/size-limited fetch pipeline.
 */
export function activityPubImageUrl(value: unknown): string | undefined {
  for (const icon of list(value).slice(0, 16)) {
    const url = isObj(icon)
      ? (linkHref(icon.url) ?? linkHref(icon.href))
      : linkHref(icon);
    if (url) return url;
  }
  return undefined;
}

/** Actor → display fields. `handle` (from fediverse:creator/WebFinger) wins over a derived one. */
export function actorToAuthor(
  actor: Json,
  verifiedBy: AttributionSource,
  handle?: string,
): FediAuthor | null {
  const id = str(actor.id);
  if (!id || !isPublicHttpsUrl(id)) return null;
  const user = clean(str(actor.preferredUsername) ?? "", 64).replace(/^@/, "");
  const acct = handle
    ? `@${handle.replace(/^@/, "")}`
    : user
      ? `@${user}@${new URL(id).hostname}`
      : "";
  const name = clean(str(actor.name) ?? "", 80) || user || acct;
  if (!name || !acct) return null;
  return { name, acct, url: linkHref(actor.url) ?? id, actor: id, avatar: activityPubImageUrl(actor.icon), verifiedBy };
}

/** fediverse:creator value → "user@domain" (accepts "@user@domain" and "acct:user@domain"). */
export function parseHandle(raw: string | undefined | null): string | null {
  const v = String(raw ?? "")
    .trim()
    .replace(/^acct:/i, "")
    .replace(/^@/, "");
  const m = /^([a-z0-9_.~-]{1,64})@([a-z0-9.-]{1,253}\.[a-z]{2,63})$/i.exec(v);
  return m ? `${m[1]}@${m[2].toLowerCase()}` : null;
}

const ATTR = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

function tags(html: string, name: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  const re = new RegExp(`<${name}\\b[^>]*>`, "gi");
  for (const m of html.matchAll(re)) {
    const attrs: Record<string, string> = {};
    for (const a of m[0].matchAll(ATTR))
      attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "");
    out.push(attrs);
    if (out.length > 200) break;
  }
  return out;
}

/** Reads only the document head: the ActivityPub alternate link and fediverse:creator handles. */
export function parseArticleHead(
  html: string,
  pageUrl: string,
): { apAlternate?: string; creators: string[]; authorLinks: string[] } {
  const end = html.search(/<\/head\s*>/i);
  const head = (end > 0 ? html.slice(0, end) : html).slice(0, 262_144);
  let apAlternate: string | undefined;
  for (const l of tags(head, "link")) {
    const rel = (l.rel ?? "").toLowerCase().split(/\s+/);
    const type = (l.type ?? "").toLowerCase();
    if (
      rel.includes("alternate") &&
      (type.startsWith("application/activity+json") ||
        (type.startsWith("application/ld+json") && type.includes("activitystreams"))) &&
      l.href
    ) {
      try {
        const u = new URL(l.href, pageUrl);
        // Only the page's own host may supply its ActivityPub representation.
        if (
          isPublicHttpsUrl(u.href) &&
          normalizeHost(u.hostname) === normalizeHost(new URL(pageUrl).hostname)
        ) {
          apAlternate = u.href;
          break;
        }
      } catch {
        /* ignore */
      }
    }
  }
  const creators = tags(head, "meta")
    .filter((m) => (m.name ?? m.property ?? "").toLowerCase() === "fediverse:creator")
    .map((m) => parseHandle(m.content))
    .filter((h): h is string => !!h);
  // rel="author" links (head <link>, or <a> anywhere): a publisher's author page is often the author's
  // ActivityPub actor too (WordPress with the ActivityPub plugin serves both at one URL).
  const authorLinks: string[] = [];
  for (const t of [...tags(head, "link"), ...tags(html.slice(0, 524_288), "a")]) {
    if (!(t.rel ?? "").toLowerCase().split(/\s+/).includes("author") || !t.href) continue;
    try {
      const u = new URL(t.href, pageUrl);
      u.hash = "";
      if (isPublicHttpsUrl(u.href) && !authorLinks.includes(u.href)) authorLinks.push(u.href);
    } catch {
      /* ignore */
    }
    if (authorLinks.length >= MAX_AUTHORS) break;
  }
  return { apAlternate, creators: [...new Set(creators)].slice(0, MAX_AUTHORS), authorLinks };
}

/** A link preview read from a page's own head (Open Graph, then Twitter cards, then <title>), as Mastodon builds
 *  its cards (app/lib/link_details_extractor.rb). Plain text only, clipped; the image only as a public https URL. */
export type PagePreview = { title: string; description?: string; image?: string; provider?: string };

export function parsePagePreview(html: string, pageUrl: string): PagePreview | null {
  const end = html.search(/<\/head\s*>/i);
  const head = (end > 0 ? html.slice(0, end) : html).slice(0, 262_144);
  const meta = new Map<string, string>();
  for (const m of tags(head, "meta")) {
    const key = (m.property ?? m.name ?? "").toLowerCase();
    if (key && m.content && !meta.has(key)) meta.set(key, m.content);
  }
  const clean = (v: string | undefined, n: number) => {
    const t = decodeEntities((v ?? "").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Math.min(Number(d), 0x10ffff))))
      .replace(/<[^>]*>/g, "").replace(/\p{Cc}|[\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/g, " ").trim();
    return t ? t.slice(0, n) : undefined;
  };
  const titleTag = /<title\b[^>]*>([\s\S]{0,1000}?)<\/title>/i.exec(head)?.[1];
  const title = clean(meta.get("og:title") ?? meta.get("twitter:title") ?? titleTag, 300);
  if (!title) return null;
  const description = clean(meta.get("og:description") ?? meta.get("twitter:description") ?? meta.get("description"), 400);
  const provider = clean(meta.get("og:site_name") ?? meta.get("application-name"), 100);
  let image: string | undefined;
  const rawImage = meta.get("og:image:secure_url") ?? meta.get("og:image") ?? meta.get("og:image:url") ?? meta.get("twitter:image") ?? meta.get("twitter:image:src");
  if (rawImage) {
    try {
      const u = new URL(rawImage, pageUrl);
      if (isPublicHttpsUrl(u.href) && u.href.length <= 2048) image = u.href;
    } catch {
      /* ignore */
    }
  }
  return { title, ...(description ? { description } : {}), ...(image ? { image } : {}), ...(provider ? { provider } : {}) };
}

/** WebFinger JRD → the ActivityPub actor URL. */
export function actorFromWebfinger(jrd: unknown): string | null {
  if (!isObj(jrd)) return null;
  for (const l of list(jrd.links)) {
    if (!isObj(l) || str(l.rel) !== "self") continue;
    const type = (str(l.type) ?? "").toLowerCase();
    if (
      (type.startsWith("application/activity+json") || type.includes("activitystreams")) &&
      isPublicHttpsUrl(str(l.href))
    )
      return str(l.href)!;
  }
  return null;
}
