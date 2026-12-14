import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
test('mobile hidden Home, Activity and Messages do not independently admit Home queries',()=>{
 const s=readFileSync('src/components/f7/FedizenMobile.tsx','utf8');
 expect(s).toContain('const f = useFedizen(visible);');expect(s).toContain('const f = useFedizen(opened);');
 expect(s).toContain('const live = visible && !!f.data?.connected');expect(s).toContain('if(!visible)return null;');
 expect(s).toContain('f.queryError ? <Block strong inset>Atlas couldn’t check your Fedizen connection.');
 const h=readFileSync('src/components/social/useFedizen.ts','utf8');
 expect(h).toContain('enabled: active && !!id');expect(h).toContain('enabled: active && shouldRequestNativeBonfireHome');
 expect(h).toContain('enabled: active && !!id && toRead.length');expect(h).toContain('!active || !nativeUnchecked');
 expect(h).toContain("offline: q.fetchStatus==='paused' && !safeHome && !restoredHome");
});
