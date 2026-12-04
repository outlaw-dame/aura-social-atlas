import { createContext } from 'react';

/** React context follows body portals without changing their positioning or
 * clipping. Default false preserves every unrelated dialog/menu's layer. */
export const ElevatedComposerLayer = createContext(false);
export const COMPOSER_MENU_LAYER = 'z-[14001]';
export const COMPOSER_CONFIRM_OVERLAY_LAYER = 'z-[14002]';
export const COMPOSER_CONFIRM_LAYER = 'z-[14003]';
