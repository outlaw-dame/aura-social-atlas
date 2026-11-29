import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, CornerUpLeft, X } from 'lucide-react';
import { closeEmbed, dockedHeight, embedPlayerState, setEmbedCollapsed, useEmbedPlayer } from '@/lib/embed-player';
import { clipArea, defaultCorner, insetWithin, nearestCorner, shownFraction, stayInline, type Box, type Corner } from '@/lib/embed-geometry';

const HEADER = 40;
const PILL_H = 48;
const GAP = 12;

const tabBarNow = () => typeof document !== 'undefined' && document.documentElement.classList.contains('atlas-has-tabbar');
const px = (v: string) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };

/** Is the slot on the page the reader is looking at (not a page behind, another tab, or a closed sheet)? */
function onShownPage(slot: HTMLElement): boolean {
  if (!slot.isConnected || slot.closest('.page-previous, .page-next, .tab:not(.tab-active), [hidden], .popup:not(.modal-in), .sheet-modal:not(.modal-in)')) return false;
  const check = (slot as HTMLElement & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
  return check ? check.call(slot, { checkOpacity: true, checkVisibilityCSS: true }) : slot.offsetParent !== null;
}

/** Where the docked player sits: a corner above the tab bar and mini player, clear of the safe areas. */
/** Safe areas and the bars' heights, resolved by the browser (custom properties holding env() don't resolve when
 *  read directly): a hidden probe padded with them. */
let probe: HTMLDivElement | null = null;
let measured: { at: number; v: { safeTop: number; safeBottom: number; toolbar: number; player: number } } | null = null;
function insets() {
  if (measured && performance.now() - measured.at < 500) return measured.v;
  if (!probe) {
    probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;padding-top:var(--atlas-sa-top,0px);padding-bottom:var(--atlas-sa-bottom,0px);padding-left:var(--f7-toolbar-height,50px);padding-right:var(--atlas-player-offset,0px)';
    document.body.appendChild(probe);
  }
  const cs = getComputedStyle(probe);
  const v = { safeTop: px(cs.paddingTop), safeBottom: px(cs.paddingBottom), toolbar: px(cs.paddingLeft) || 50, player: px(cs.paddingRight) };
  measured = { at: performance.now(), v };
  return v;
}

function dockBox(corner: Corner, w: number, h: number): Box {
  const { safeTop, safeBottom, toolbar, player } = insets();
  // Above the bottom tab bar where there is one (measured: its height includes the home indicator), and above the
  // podcast mini player.
  const bar = document.documentElement.dataset.nav === 'tabbar' ? document.querySelector('.atlas-tabbar')?.getBoundingClientRect() : undefined;
  const floor = (bar && bar.height ? Math.min(bar.top, innerHeight - safeBottom) : innerHeight - safeBottom - (tabBarNow() ? toolbar : 0)) - player;
  const left = corner.endsWith('l') ? GAP : innerWidth - w - GAP;
  const top = corner.startsWith('t') ? safeTop + 56 + GAP : floor - h - GAP;
  return { left, top, width: w, height: h };
}

/**
 * The service player that's playing (YouTube, Spotify, Apple Music…), after Arc's Mini Player and improved for an app
 * people keep scrolling while they listen:
 *  - While its post is on screen it sits exactly over it and scrolls with it, clipped to the page between its bars.
 *  - Scroll away, or open another page, and it glides into a corner (bottom left on tab-bar phones, clear of
 *    Compose; drag it to any corner). Scroll back and it returns to its post.
 *  - Docked, a slim bar says what it is and offers: back to its post, fold it into a small pill (it keeps playing;
 *    the pill gives the page back), and close. Music docks at the service's compact height.
 * The iframe is created once and only ever repositioned: moving an iframe in the DOM reloads it.
 */
export function EmbedStage() {
  const s = useEmbedPlayer();
  const frame = useRef<HTMLDivElement>(null);
  const [inline, setInline] = useState(false);
  const inlineNow = useRef(false);
  const [corner, setCorner] = useState<Corner>(() => defaultCorner(tabBarNow()));
  /** The reader dragged it somewhere: keep that corner. Otherwise each new player starts in the default one (the
   *  layout, phone or desktop, is only known once the app has laid itself out). */
  const moved = useRef(false);
  const cornerNow = useRef(corner);
  cornerNow.current = corner;
  const collapsedNow = useRef(s.collapsed);
  collapsedNow.current = s.collapsed;
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const now = s.now;

  // Follow the slot frame by frame (scrolling, Framework7's page transitions, layout changes): read one rect, write
  // only what changed. When the slot isn't shown, place the dock.
  useEffect(() => { if (now && !moved.current) setCorner(defaultCorner(tabBarNow())); }, [now]);
  useEffect(() => {
    if (!now) return;
    let raf = 0, last = '';
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const el = frame.current;
      if (!el) return;
      const { slot } = embedPlayerState();
      let box: Box | null = null, clip = 'none';
      let wantInline = false;
      if (slot && onShownPage(slot)) {
        const r = slot.getBoundingClientRect();
        const root = slot.closest<HTMLElement>('.page-content');
        const rr = root?.getBoundingClientRect();
        const cs = root ? getComputedStyle(root) : null;
        const area = clipArea(rr ? { top: rr.top, left: rr.left, width: rr.width, height: rr.height } : null,
          { top: cs ? px(cs.paddingTop) : 0, bottom: cs ? px(cs.paddingBottom) : 0 }, { width: innerWidth, height: innerHeight });
        const slotBox = { top: r.top, left: r.left, width: r.width, height: r.height };
        wantInline = stayInline(inlineNow.current, shownFraction(slotBox, area));
        if (wantInline) {
          box = slotBox;
          const i = insetWithin(slotBox, area);
          clip = `inset(${i.top}px ${i.right}px ${i.bottom}px ${i.left}px round 18px)`;
        }
      }
      if (!wantInline) {
        const video = now.embed.kind === 'video';
        const w = video ? Math.min(340, innerWidth * 0.62, innerHeight * 0.8) : Math.min(400, innerWidth - 2 * GAP);
        const body = video ? w / (now.embed.aspect ?? 16 / 9) : dockedHeight(now.embed);
        box = collapsedNow.current ? dockBox(cornerNow.current, Math.min(300, innerWidth - 2 * GAP), PILL_H) : dockBox(cornerNow.current, w, HEADER + body);
      }
      if (wantInline !== inlineNow.current) {
        inlineNow.current = wantInline;
        setInline(wantInline);
        if (!reduce) { el.classList.add('is-moving'); setTimeout(() => el.classList.remove('is-moving'), 320); }
      }
      if (!box) return;
      const key = `${box.left}|${box.top}|${box.width}|${box.height}|${clip}`;
      if (key === last) return;
      last = key;
      el.style.transform = `translate3d(${Math.round(box.left)}px, ${Math.round(box.top)}px, 0)`;
      el.style.width = `${Math.round(box.width)}px`;
      el.style.height = `${Math.round(box.height)}px`;
      el.style.clipPath = clip;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [now]);

  if (!now || typeof document === 'undefined') return null;
  const { embed } = now;
  const docked = !inline;
  const collapsed = docked && s.collapsed;
  const backToPost = () => {
    setEmbedCollapsed(false);
    const { slot } = embedPlayerState();
    if (slot && slot.isConnected) slot.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
    else window.open(now.url, '_blank', 'noopener,noreferrer');
  };
  // Drag the bar to another corner.
  const onPointerDown = (e: React.PointerEvent) => {
    if (!docked || (e.target as HTMLElement).closest('button')) return;
    drag.current = { x: e.clientX, y: e.clientY, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || !frame.current) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 6) d.moved = true;
    frame.current.style.translate = d.moved ? `${dx}px ${dy}px` : '';
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (frame.current) frame.current.style.translate = '';
    if (d?.moved) { moved.current = true; setCorner(nearestCorner(e.clientX, e.clientY, { width: innerWidth, height: innerHeight })); }
  };

  const title = now.title ?? `${embed.name} player`;
  return createPortal(<div ref={frame} className={`atlas-embed-float atlas-embed-float-${embed.kind}${docked ? ' is-docked' : ' is-inline'}${collapsed ? ' is-collapsed' : ''}`}
    data-corner={corner} role="region" aria-label={`Playing: ${title}`}>
    <div className="atlas-embed-float-bar" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} aria-hidden={!docked}>
      <span className="atlas-embed-float-text"><small>{embed.name}</small><b>{title}</b></span>
      <button type="button" onClick={backToPost} aria-label="Back to the post" title="Back to the post" tabIndex={docked ? 0 : -1}><CornerUpLeft /></button>
      <button type="button" onClick={() => setEmbedCollapsed(!s.collapsed)} aria-label={collapsed ? 'Show the player' : 'Fold the player away (it keeps playing)'} aria-expanded={!collapsed}
        title={collapsed ? 'Show the player' : 'Fold away'} tabIndex={docked ? 0 : -1}>{collapsed ? <ChevronUp /> : <ChevronDown />}</button>
      <button type="button" onClick={closeEmbed} aria-label={`Stop and close ${embed.name}`} title="Close" tabIndex={docked ? 0 : -1}><X /></button>
    </div>
    <div className="atlas-embed-float-body">
      <iframe src={embed.src} title={`${embed.name}: ${title}`} allow={embed.allow} sandbox={embed.sandbox} allowFullScreen
        referrerPolicy="strict-origin-when-cross-origin" />
    </div>
  </div>, document.body);
}
