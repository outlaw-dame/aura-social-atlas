import { Link } from '@tanstack/react-router';
import { ArrowLeft, Bell, ChevronRight, Moon, Palette, Smartphone, Sparkle, Sun, SunDim, SunMoon, ShieldCheck, Tag, FileUp } from 'lucide-react';
import { useEffect, useState } from 'react';
import { describeProfile, detectProfile, readEnv, watchDeviceProfile } from '@/lib/device-profile';
import { NotificationSettings } from './NotificationSettings';
import { FollowedHashtags } from './FollowedHashtags';
import { ModerationPage } from './ModerationPage';
import { ImportPage } from './ImportPage';
import { IntelligenceSettings } from './IntelligenceSettings';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { AccentPicker } from './AccentPicker';
import { AvatarShapePicker } from './AvatarShapePicker';
import { ReadingSettings } from './ReadingSettings';
import { setThemeMode, useThemeMode, type ThemeMode } from '@/lib/theme-mode';

export function Preferences({ page }: { page: 'settings' | 'intelligence' | 'appearance' | 'moderation' | 'hashtags' | 'notifications' | 'import' }) {
  const title = page === 'settings' ? 'Settings' : page === 'intelligence' ? 'Intelligence' : page === 'moderation' ? 'Moderation' : page === 'hashtags' ? 'Followed hashtags' : page === 'notifications' ? 'Notifications' : page === 'import' ? 'Import' : 'Appearance';
  return <section className="max-w-2xl animate-float-up">
    {page !== 'settings' && <Button asChild variant="ghost" className="mb-5 px-0"><Link to="/settings"><ArrowLeft />Settings</Link></Button>}
    <h1 className="font-serif text-4xl leading-tight sm:text-5xl">{title}</h1>
    {page === 'settings' ? <><nav aria-label="Settings categories" className="mt-8 divide-y divide-border border-y border-border">
      <Button asChild variant="ghost" className="h-auto w-full justify-start rounded-none py-5"><Link to="/settings/intelligence"><Sparkle /><span className="flex-1 text-left">Intelligence</span><ChevronRight /></Link></Button>
      <Button asChild variant="ghost" className="h-auto w-full justify-start rounded-none py-5"><Link to="/settings/notifications"><Bell /><span className="flex-1 text-left">Notifications</span><ChevronRight /></Link></Button>
      <Button asChild variant="ghost" className="h-auto w-full justify-start rounded-none py-5"><Link to="/settings/appearance"><Palette /><span className="flex-1 text-left">Appearance</span><ChevronRight /></Link></Button>
      <Button asChild variant="ghost" className="h-auto w-full justify-start rounded-none py-5"><Link to="/settings/moderation"><ShieldCheck /><span className="flex-1 text-left">Moderation</span><ChevronRight /></Link></Button>
      <Button asChild variant="ghost" className="h-auto w-full justify-start rounded-none py-5"><Link to="/settings/hashtags"><Tag /><span className="flex-1 text-left">Followed hashtags</span><ChevronRight /></Link></Button>
      <Button asChild variant="ghost" className="h-auto w-full justify-start rounded-none py-5"><Link to="/settings/import"><FileUp /><span className="flex-1 text-left">Import</span><ChevronRight /></Link></Button>
    </nav><ThisDevice /></> : page === 'moderation' ? <ModerationPage /> : page === 'hashtags' ? <FollowedHashtags /> : page === 'notifications' ? <NotificationSettings /> : page === 'import' ? <ImportPage /> : page === 'intelligence' ? <IntelligenceSettings /> : <div className="mt-8 border-y border-border py-6"><h2 className="mb-4 text-base font-semibold">Color theme</h2><ThemeChoice /><h2 className="mb-1 mt-8 text-base font-semibold">Accent color</h2><p className="mb-4 text-sm text-muted-foreground">Used for buttons, the podcast player and highlights.</p><AccentPicker /><h2 className="mb-1 mt-8 text-base font-semibold">Avatars</h2><p className="mb-4 text-sm text-muted-foreground">How people, groups and podcasts are pictured across Atlas.</p><AvatarShapePicker /><ReadingSettings /></div>}
  </section>;
}
const THEMES: { mode: ThemeMode; label: string; icon: typeof Sun }[] = [
  { mode: 'light', label: 'Light', icon: Sun }, { mode: 'dim', label: 'Dim', icon: SunDim },
  { mode: 'dark', label: 'Dark', icon: Moon }, { mode: 'system', label: 'Match device', icon: SunMoon },
];
function ThemeChoice() {
  const mode = useThemeMode();
  return <>
    <div role="group" aria-label="Color theme" className="flex flex-wrap gap-3">{THEMES.map(t => <Button key={t.mode} aria-pressed={mode === t.mode} variant={mode === t.mode ? 'secondary' : 'outline'} className={mode === t.mode ? 'ring-1 ring-ring' : ''} onClick={() => setThemeMode(t.mode)}><t.icon />{t.label}</Button>)}</div>
    <p className="mt-2 text-sm text-muted-foreground">Match device uses Dim when your device is set to dark.</p>
  </>;
}

/** Settings → This device: what Atlas made of the screen it is on, updating as the window changes (unfolding an
 *  iPhone Duo, rotating, resizing), so a layout question can be answered by looking here. */
function ThisDevice() {
  const [now, setNow] = useState<{ label: string; width: number; height: number; nav: string } | null>(null);
  useEffect(() => {
    // The site's own widths (Discovery): a menu below 768 px, an icon rail to 1024 px, then the sidebar.
    const read = () => {
      const w = window.innerWidth, h = window.innerHeight;
      setNow({ label: describeProfile(detectProfile(readEnv())), width: w, height: h, nav: w < 768 ? 'menu' : w < 1024 ? 'icon rail' : 'sidebar' });
    };
    read();
    return watchDeviceProfile(read);
  }, []);
  if (!now) return null;
  return <section aria-labelledby="this-device" className="mt-8">
    <h2 id="this-device" className="mb-2 flex items-center gap-2 text-base font-semibold"><Smartphone className="size-4" />This device</h2>
    <p className="text-sm text-muted-foreground" aria-live="polite">{now.label} · {now.width} × {now.height} · {now.nav}</p>
  </section>;
}
