import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { COMPOSER_MENU_LAYER, COMPOSER_CONFIRM_OVERLAY_LAYER, COMPOSER_CONFIRM_LAYER } from '../src/components/ui/composer-layer';

describe('article composer nested portal contract', () => {
  test('nested menus and confirmation stack above the article reply, with confirmation on top', () => {
    const value = (layer: string) => Number(layer.match(/\[(\d+)\]/)?.[1]);
    expect(value(COMPOSER_MENU_LAYER)).toBeGreaterThan(14000);
    expect(value(COMPOSER_CONFIRM_OVERLAY_LAYER)).toBeGreaterThan(value(COMPOSER_MENU_LAYER));
    expect(value(COMPOSER_CONFIRM_LAYER)).toBeGreaterThan(value(COMPOSER_CONFIRM_OVERLAY_LAYER));
  });
  test('elevation is opt-in and applies to all three nested portal primitives', () => {
    const src = (file: string) => readFileSync(file, 'utf8');
    expect(src('src/components/ui/composer-layer.ts')).toContain('createContext(false)');
    expect(src('src/components/social/ReplyComposer.tsx')).toContain('<ElevatedComposerLayer.Provider value={aboveArticle}>');
    for (const name of ['popover', 'select']) {
      const wrapper = src('src/components/ui/' + name + '.tsx');
      expect(wrapper).toContain('React.useContext(ElevatedComposerLayer)');
      expect(wrapper).toContain('elevated && COMPOSER_MENU_LAYER');
    }
    const alert = src('src/components/ui/alert-dialog.tsx');
    expect(alert).toContain('elevated ? COMPOSER_CONFIRM_OVERLAY_LAYER : undefined');
    expect(alert).toContain('elevated && COMPOSER_CONFIRM_LAYER');
  });
});
