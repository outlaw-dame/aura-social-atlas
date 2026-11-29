import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, CornerUpLeft, X } from 'lucide-react';
import { closeEmbed, dockedHeight, embedPlayerState, registerEmbedStage, revealEmbedSlot, setEmbedCollapsed, unregisterEmbedStage, useEmbedPlayer } from '@/lib/embed-player';
import { clearOf, clipArea, defaultCorner, embedFramePace, inlineClip, insetWithin, intersect, nearestCorner, shownFraction, stayInline, type Box, type Corner } from '@/lib/embed-geometry';

const HEADER = 40;
const PILL_H = 48;
const GAP = 12;
/** Docked: above Framework7's popups (11000), so a profile opened over the feed doesn't hide what's playing, and
 *  below its sheets, action sheets, dialogs and popovers (12500–13500), which are brief and should cover it. */
const DOCK_Z = 12000;

/** The page's own floating controls, drawn over its posts: the player leaves a hole for them while it's over a post. */
const OVER_PAGE = '.atlas-fab, .atlas-new-posts, .atlas-bsky-tabs';

const tabBarNow = () => typeof document !== 'undefined' && document.documentElement.classList.contains('atlas-has-tabbar');
const px = (v: string) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const boxOf = (r: DOMRect): Box => ({ top: r.top, left: r.left, width: r.width, height: r.height });
const shown = (el: Element) => {
  const check = (el as HTMLElement & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
  return check ? check.call(el, { checkOpacity: true, checkVisibilityCSS: true }) : (el as HTMLElement).offsetParent !== null;
};

/** A control's corner radius in pixels (Framework7 rounds the button's link inside it; 50% means round). */
function cornerRadius(el: HTMLElement): number {
  const r = boxOf(el.getBoundingClientRect());
  let best = 0;
  for (const e of [el, el.firstElementChild].filter(Boolean) as Element[]) {
    const v = getComputedStyle(e).borderTopLeftRadius;
    best = Math.max(best, v.endsWith('%') ? (parseFloat(v) / 100) * Math.min(r.width, r.height) : px(v));
  }
  return best;
}

/** Is the slot on the page the reader is looking at (not a page behind, another tab, or a closed sheet)? */
function onShownPage(slot: HTMLElement): boolean {
  if (!slot.isConnected || slot.closest('.page-previous, .page-next, .tab:not(.tab-active), [hidden], .popup:not(.modal-in), .sheet-modal:not(.modal-in)')) return false;
  return shown(slot);
}

/**
 * What clips the slot (its scrolling boxes: Framework7's .page-content, a dialog's scrolling body), and how high the
 * player must be stacked to be seen over it: just above the outermost stacking layer it's in (a page, a popup, a
 * dialog). Read from the DOM, so cached for a moment per slot.
 */
type SlotContext = { at: number; clips: { el: HTMLElement; page: boolean }[]; z: number };
const contexts = new WeakMap<HTMLElement, SlotContext>();
function slotContext(slot: HTMLElement): SlotContext {
  const hit = contexts.get(slot);
  if (hit && performance.now() - hit.at < 1000) return hit;
  const clips: SlotContext['clips'] = [];
  let z = 0;
  for (let el = slot.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const cs = getComputedStyle(el);
    if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible' || /paint|strict|content/.test(cs.contain)) clips.push({ el, page: el.classList.contains('page-content') });
    const zi = parseInt(cs.zIndex, 10);
    if (cs.position !== 'static' && Number.isFinite(zi)) z = zi; // the outermost wins: the loop walks outwards
  }
  const ctx = { at: performance.now(), clips, z: Math.max(1, z + 1) };
  contexts.set(slot, ctx);
  return ctx;
}

/** The part of the screen the slot can show in: inside every box that clips it, and clear of Framework7's bars
 *  (drawn over the page's padding). */
function visibleArea(ctx: SlotContext): Box {
  const viewport = { width: innerWidth, height: innerHeight };
  let area: Box = { top: 0, left: 0, width: innerWidth, height: innerHeight };
  for (const { el, page } of ctx.clips) {
    const r = boxOf(el.getBoundingClientRect());
    if (page) {
      const cs = getComputedStyle(el);
      area = intersect(area, clipArea(r, { top: px(cs.paddingTop), bottom: px(cs.paddingBottom) }, viewport));
    } else area = intersect(area, r);
  }
  return area;
}

/** Is the visible part of the slot covered by something drawn over the page (a popup, a dialog and its dimming)?
 *  Three points down its middle are hit-tested; it's covered only if all three are, so a small pill passing over it
 *  while scrolling doesn't send the player to the dock. */
function covered(slot: HTMLElement, visible: Box, float: HTMLElement): boolean {
  const x = visible.left + visible.width / 2;
  let hits = 0;
  for (const f of [0.25, 0.5, 0.75]) {
    const top = document.elementsFromPoint(x, visible.top + visible.height * f).find(e => !float.contains(e));
    if (!top || !slot.contains(top)) hits++;
  }
  return hits === 3;
}

/** Safe areas and the bars' heights, resolved by the browser (custom properties holding env() don't resolve when
 *  read directly): a hidden probe padded with them. */
let probe: HTMLDivElement | null = null;
let measured: { at: number; v: { safeTop: number; safeBottom: number; safeLeft: number; safeRight: number; player: number } } | null = null;
function insets() {
  if (measured && performance.now() - measured.at < 500) return measured.v;
  if (!probe || !probe.isConnected) {
    probe = document.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;'
      + 'padding:var(--atlas-sa-top,0px) var(--atlas-sa-right,0px) var(--atlas-sa-bottom,0px) var(--atlas-sa-left,0px);'
      + 'margin-top:var(--atlas-player-offset,0px)';
    document.body.appendChild(probe);
  }
  const cs = getComputedStyle(probe);
  const v = { safeTop: px(cs.paddingTop), safeRight: px(cs.paddingRight), safeBottom: px(cs.paddingBottom), safeLeft: px(cs.paddingLeft), player: px(cs.marginTop) };
  measured = { at: performance.now(), v };
  return v;
}

const visibleRect = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].filter(shown).map(e => boxOf(e.getBoundingClientRect())).filter(r => r.width > 0 && r.height > 0);

/** Where the docked player sits: a corner of the app's main column (clear of a rail, sidebar or side tab bar), below
 *  the top bar, above the bottom tab bar and podcast player, inside the safe areas, and clear of the floating
 *  buttons and the floating video. */
function dockBox(corner: Corner, w: number, h: number): Box {
  const { safeTop, safeBottom, safeLeft, safeRight, player } = insets();
  const nav = document.documentElement.dataset.nav;
  const main = document.querySelector<HTMLElement>('.view-main');
  const col = main && shown(main) ? main.getBoundingClientRect() : null;
  const left = Math.max(col?.left ?? 0, safeLeft) + GAP;
  const right = Math.min(col?.right ?? innerWidth, innerWidth - safeRight) - GAP;
  // The bottom tab bar is measured (its height includes the home indicator).
  const bar = nav === 'tabbar' ? document.querySelector('.atlas-tabbar')?.getBoundingClientRect() : undefined;
  const floor = (bar && bar.height ? Math.min(bar.top, innerHeight - safeBottom) : innerHeight - safeBottom) - player;
  // Below whatever top bar is showing (the phone app's navbar, the site's header); else the iOS bar height.
  const tops = visibleRect('.view-main .page-current > .navbar, .view-main > .navbars, .social-header').map(r => r.top + r.height).filter(b => b < innerHeight / 2);
  const ceiling = Math.max(safeTop + 44, ...tops);
  const width = Math.min(w, Math.max(0, right - left));
  const box = { left: corner.endsWith('l') ? left : right - width, top: corner.startsWith('t') ? ceiling + GAP : floor - h - GAP, width, height: h };
  return clearOf(box, corner, visibleRect('.page-current .atlas-fab, .atlas-pip:not([hidden])'), GAP);
}

/**
 * The service player that's playing (YouTube, Spotify, Apple Music…), after Arc's Mini Player and improved for an app
 * people keep scrolling while they listen:
 *  - While its post is on screen it sits exactly over it and scrolls with it, clipped to what clips the post (the
 *    page between its bars, a dialog's body), and stacked just above the layer the post is in.
 *  - Scroll away, open another page or a profile over it, and it glides into a corner (bottom left on tab-bar phones,
 *    clear of Compose; drag it, or use the arrow keys on its bar, to move it to any corner). Scroll back and it
 *    returns to its post.
 *  - Docked, a slim bar says what it is and offers: back to its post, fold it into a small pill (it keeps playing;
 *    the pill gives the page back), and close. Music docks at the service's compact height.
 * The iframe is created once and only ever repositioned: moving an iframe in the DOM reloads it. Mounted once, at the
 * root of the app (and the Device Lab's), so changing routes doesn't remount it either.
 */
export function EmbedStage() {
  const s = useEmbedPlayer();
  const [id, setId] = useState<number | null>(null);
  useEffect(() => { const i = registerEmbedStage(); setId(i); return () => unregisterEmbedStage(i); }, []);
  const frame = useRef<HTMLDivElement>(null);
  const [inline, setInline] = useState(false);
  const inlineNow = useRef(false);
  const [corner, setCorner] = useState<Corner>(() => defaultCorner(tabBarNow()));
  /** The reader moved it: keep that corner. Otherwise each new player starts in the default one (the layout, phone or
   *  desktop, is only known once the app has laid itself out). */
  const moved = useRef(false);
  const cornerNow = useRef(corner);
  cornerNow.current = corner;
  const collapsedNow = useRef(s.collapsed);
  collapsedNow.current = s.collapsed;
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  /** Write the position on the next frame even if it hasn't changed (after a drag moved the player by hand). */
  const dirty = useRef(false);
  /** Ask for a frame now. The loop only follows every frame while something moves and otherwise checks every 500 ms,
   *  so the player's own changes (another corner, folded or shown, let go after a drag) must wake it or they wait. */
  const wake = useRef<() => void>(() => {});
  const now = s.now && s.now.hosted && s.stage === id ? s.now : undefined;

  useEffect(() => { if (now && !moved.current) setCorner(defaultCorner(tabBarNow())); }, [now]);
  // Follow the slot frame by frame (scrolling, Framework7's page transitions, layout changes): read its rect, write
  // only what changed. When no slot is shown, place the dock.
  useEffect(() => {
    if (!now) return;
    let raf = 0, idleTimer = 0, last = '', settle = 0, movingUntil = 0, stopped = false;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Geometry is expensive: DOM hit-testing, computed styles, clip and stack
    // measurements. Only follow every animation frame while the layout is
    // actually changing. At rest, a bounded low-frequency check also catches
    // unobservable cross-frame geometry changes without burning 60 fps.
    const tick = () => {
      raf = 0;
      if (embedFramePace(performance.now(), movingUntil, document.hidden) === 'hidden') {
        idleTimer = window.setTimeout(() => schedule(false), 1500);
        return;
      }
      const el = frame.current;
      if (!el) return;
      let box: Box | null = null, clip = 'none', z = DOCK_Z;
      let wantInline = false;
      for (const slot of embedPlayerState().slots) {
        if (!onShownPage(slot)) continue;
        const ctx = slotContext(slot);
        const area = visibleArea(ctx);
        const slotBox = boxOf(slot.getBoundingClientRect());
        if (!stayInline(inlineNow.current, shownFraction(slotBox, area))) continue;
        if (covered(slot, intersect(slotBox, area), el)) continue;
        wantInline = true;
        box = slotBox;
        z = ctx.z;
        const holes = [...(slot.closest('.page') ?? document).querySelectorAll<HTMLElement>(OVER_PAGE)].filter(shown)
          .map(o => ({ box: boxOf(o.getBoundingClientRect()), radius: cornerRadius(o) }));
        clip = inlineClip(slotBox, insetWithin(slotBox, area), 18, holes);
        break;
      }
      if (!wantInline) {
        const video = now.embed.kind === 'video';
        // Twitch's player needs at least 400 × 300 (its embedding rules), so its dock is never smaller.
        const twitch = now.embed.provider === 'twitch';
        const w = twitch ? Math.min(innerWidth - 2 * GAP, 400) : video ? Math.min(340, innerWidth * 0.62, innerHeight * 0.8) : Math.min(400, innerWidth - 2 * GAP);
        const body = twitch ? Math.max(300, w * 3 / 4) : video ? w / (now.embed.aspect ?? 16 / 9) : dockedHeight(now.embed);
        box = collapsedNow.current ? dockBox(cornerNow.current, Math.min(300, innerWidth - 2 * GAP), PILL_H) : dockBox(cornerNow.current, w, HEADER + body);
      }
      if (wantInline !== inlineNow.current) {
        inlineNow.current = wantInline;
        setInline(wantInline);
        if (!reduce) { el.classList.add('is-moving'); clearTimeout(settle); settle = window.setTimeout(() => el.classList.remove('is-moving'), 320); }
      }
      if (!box) return;
      const key = `${box.left}|${box.top}|${box.width}|${box.height}|${clip}|${z}`;
      if (key !== last || dirty.current) {
        last = key;
        dirty.current = false;
        el.style.transform = `translate3d(${Math.round(box.left)}px, ${Math.round(box.top)}px, 0)`;
        el.style.width = `${Math.round(box.width)}px`;
        el.style.height = `${Math.round(box.height)}px`;
        el.style.clipPath = clip;
        el.style.zIndex = String(z);
      }
      if (embedFramePace(performance.now(), movingUntil, document.hidden) === 'active') schedule(false);
      else idleTimer = window.setTimeout(() => schedule(false), 500);
    };
    const schedule = (moving = true) => {
      if (stopped) return;
      if (moving) movingUntil = performance.now() + 350;
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = 0; }
      if (!raf) raf = requestAnimationFrame(tick);
    };
    const onMove = () => schedule(true);
    wake.current = onMove;
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    window.visualViewport?.addEventListener('scroll', onMove);
    window.visualViewport?.addEventListener('resize', onMove);
    document.addEventListener('transitionrun', onMove, true);
    document.addEventListener('transitionend', onMove, true);
    document.addEventListener('animationstart', onMove, true);
    document.addEventListener('animationend', onMove, true);
    document.addEventListener('visibilitychange', onMove);
    // A picture or embed finishing loading can resize the post (load doesn't bubble; capture sees it).
    document.addEventListener('load', onMove, true);
    // Modal visibility, active tab, and dynamic post-slot registration can
    // change without scrolling. Ignore mutations caused by this stage itself.
    const changes = new MutationObserver(records => {
      if (records.some(record => !frame.current?.contains(record.target))) schedule(true);
    });
    changes.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'hidden', 'aria-hidden', 'open'] });
    schedule(true);
    return () => {
      stopped = true;
      wake.current = () => {};
      cancelAnimationFrame(raf);
      clearTimeout(idleTimer);
      clearTimeout(settle);
      changes.disconnect();
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
      window.visualViewport?.removeEventListener('scroll', onMove);
      window.visualViewport?.removeEventListener('resize', onMove);
      document.removeEventListener('transitionrun', onMove, true);
      document.removeEventListener('transitionend', onMove, true);
      document.removeEventListener('animationstart', onMove, true);
      document.removeEventListener('animationend', onMove, true);
      document.removeEventListener('visibilitychange', onMove);
      document.removeEventListener('load', onMove, true);
    };
  }, [now]);
  // Moved to another corner, folded or shown: place it on the next frame.
  useEffect(() => { wake.current(); }, [corner, s.collapsed]);

  if (!now || typeof document === 'undefined') return null;
  const { embed } = now;
  const docked = !inline;
  const collapsed = docked && s.collapsed;
  const firstSlot = () => embedPlayerState().slots.find(x => x.isConnected);
  const backToPost = () => {
    setEmbedCollapsed(false);
    const slots = embedPlayerState().slots.filter(x => x.isConnected);
    const slot = slots.find(onShownPage) ?? slots[0];
    if (!slot) { if (now.url) window.open(now.url, '_blank', 'noopener,noreferrer'); return; }
    // Its tab or page may be behind another (another tab, a pushed page, a popup): bring it to the front first (the
    // phone app knows how; it does nothing when it's already there), then scroll.
    revealEmbedSlot(slot);
    requestAnimationFrame(() => requestAnimationFrame(() =>
      slot.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' })));
  };
  const close = () => {
    // Focus was on the player, which is going: give it back to the post's Play button.
    const hadFocus = frame.current?.contains(document.activeElement);
    const slot = firstSlot();
    closeEmbed();
    if (hadFocus && slot) requestAnimationFrame(() => slot.querySelector<HTMLElement>('button')?.focus());
  };
  const moveTo = (c: Corner) => { moved.current = true; setCorner(c); };
  // Drag the bar to another corner. Pointer-downs stop here: a dialog open underneath would take one for a click
  // outside it and close.
  const onPointerDown = (e: React.PointerEvent) => {
    e.stopPropagation();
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
  const endDrag = (e: React.PointerEvent, snap: boolean) => {
    const d = drag.current;
    drag.current = null;
    const el = frame.current;
    if (!el) return;
    // Glide to the corner from where it was let go, not from where the drag began.
    if (d?.moved) {
      const r = el.getBoundingClientRect();
      el.style.transition = 'none';
      el.style.transform = `translate3d(${Math.round(r.left)}px, ${Math.round(r.top)}px, 0)`;
      el.style.translate = '';
      void el.offsetWidth; // apply that without animating, before the glide to the corner
      el.style.transition = '';
      dirty.current = true;
    }
    el.style.translate = '';
    if (snap && d?.moved) moveTo(nearestCorner(e.clientX, e.clientY, { width: innerWidth, height: innerHeight }));
    // Let go in the same corner (or cancelled): no state changes, so wake the loop to glide back from here.
    if (d?.moved) wake.current();
  };
  // The arrow keys move it too, for anyone not dragging.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const c = cornerNow.current;
    const next = ({ ArrowUp: `t${c[1]}`, ArrowDown: `b${c[1]}`, ArrowLeft: `${c[0]}l`, ArrowRight: `${c[0]}r` } as Record<string, string>)[e.key];
    if (!docked || !next || next === c) return;
    e.preventDefault();
    moveTo(next as Corner);
  };

  const title = now.title ?? `${embed.name} player`;
  return createPortal(<div ref={frame} className={`atlas-embed-float atlas-embed-float-${embed.kind}${docked ? ' is-docked' : ' is-inline'}${collapsed ? ' is-collapsed' : ''}`}
    data-corner={corner} role="region" aria-label={`Playing: ${title}`} onPointerDown={e => e.stopPropagation()}>
    <div className="atlas-embed-float-bar" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={e => endDrag(e, true)}
      onPointerCancel={e => endDrag(e, false)} onLostPointerCapture={e => { if (drag.current) endDrag(e, true); }} onKeyDown={onKeyDown}
      aria-hidden={!docked} title={docked ? 'Drag, or use the arrow keys, to move it to another corner' : undefined}>
      <span className="atlas-embed-float-text"><small>{embed.name}</small><b>{title}</b></span>
      <button type="button" onClick={backToPost} aria-label="Back to the post" title="Back to the post" tabIndex={docked ? 0 : -1}><CornerUpLeft /></button>
      <button type="button" onClick={() => setEmbedCollapsed(!s.collapsed)} aria-label={collapsed ? 'Show the player' : 'Fold the player away (it keeps playing)'} aria-expanded={!collapsed}
        title={collapsed ? 'Show the player' : 'Fold away'} tabIndex={docked ? 0 : -1}>{collapsed ? <ChevronUp /> : <ChevronDown />}</button>
      <button type="button" onClick={close} aria-label={`Stop and close ${embed.name}`} title="Close" tabIndex={docked ? 0 : -1}><X /></button>
    </div>
    <div className="atlas-embed-float-body">
      <iframe src={embed.src} title={`${embed.name}: ${title}`} allow={embed.allow} sandbox={embed.sandbox} allowFullScreen
        referrerPolicy="strict-origin-when-cross-origin" />
    </div>
  </div>, document.body);
}
