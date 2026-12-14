// Real Chromium-family browser acceptance, isolated loopback fixture and temporary profile.
// No Atlas credentials, Supabase, external providers or live storage.
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {strict as assert} from 'node:assert';

const browser=process.env.ATLAS_TEST_CHROMIUM;
if(!browser)throw Error('ATLAS_TEST_CHROMIUM must name the CI browser executable');
const profile=await mkdtemp(join(tmpdir(),'atlas-checkpoint-browser-'));
const built=await Bun.build({entrypoints:['scripts/fixtures/discovery-checkpoint-browser.ts'],target:'browser',minify:false});
if(!built.success||built.outputs.length!==1)throw Error('Browser fixture build failed: '+built.logs.join('\n'));
const bundle=await built.outputs[0].text();
const latencyBuilt=await Bun.build({entrypoints:['scripts/fixtures/feed-latency-browser.tsx'],target:'browser',minify:false,define:{'import.meta.env.VITE_ATLAS_FEED_DIAGNOSTICS':'"enabled"','process.env.NODE_ENV':'"production"'}});
if(!latencyBuilt.success||latencyBuilt.outputs.length!==1)throw Error('Feed fixture build failed: '+latencyBuilt.logs.join('\n'));
const latencyBundle=await latencyBuilt.outputs[0].text();
const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
  const path=new URL(req.url).pathname;
  if(path==='/feed-latency.js')return new Response(latencyBundle,{headers:{'Content-Type':'text/javascript','Cache-Control':'no-store'}});
  if(path==='/feed-latency')return new Response('<!doctype html><meta charset=utf-8><div id="app"></div><script type=module src="/feed-latency.js"></script>',{headers:{'Content-Type':'text/html','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'self'"}});
  if(path==='/fixture.js')return new Response(bundle,{headers:{'Content-Type':'text/javascript','Cache-Control':'no-store'}});
  if(path==='/')return new Response('<!doctype html><meta charset=utf-8><script type=module src="/fixture.js"></script>',{headers:{'Content-Type':'text/html','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'self'"}});
  return new Response(null,{status:404});
}});
const origin='http://127.0.0.1:'+server.port;
let proc,group;
async function startBrowser(){
  await rm(join(profile,'DevToolsActivePort'),{force:true});
  proc=Bun.spawn(['setsid',browser,'--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'],{stdout:'ignore',stderr:'inherit'});
  const pid=proc.pid;
  // Only kill our own isolated process group. Never signal a shared runner
  // group or guess a PID from unrelated browser processes.
  group=await until(async()=>{
    const p=Bun.spawnSync(['ps','-o','pgid=','-p',String(pid)],{stderr:'ignore'});
    return Number(new TextDecoder().decode(p.stdout).trim())===pid?pid:null;
  },'isolated browser process group',5000);
  const port=await until(async()=>{try{return Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{return null;}},'Chromium debug port');
  const http='http://127.0.0.1:'+port;
  const meta=await (await fetch(http+'/json/version',{signal:AbortSignal.timeout(5000)})).json();
  return {http,connection:cdp(meta.webSocketDebuggerUrl)};
}
async function terminateBrowserAbruptly(){
  if(!group||group!==proc?.pid)throw Error('Browser process group not isolated');
  process.kill(-group,'SIGKILL');
  const exit=await Promise.race([proc.exited,sleep(5000).then(()=>null)]);
  assert.equal(exit,137,'must observe SIGKILL exit, not normal shutdown');
  await until(()=>{
    const p=Bun.spawnSync(['ps','-eo','pgid=,stat='],{stderr:'ignore'});
    if(p.exitCode!==0)throw Error('Cannot verify process-group exit');
    return !new TextDecoder().decode(p.stdout).split('\n').some(line=>{
      const [gid,stat]=line.trim().split(/\s+/);
      return Number(gid)===group&&stat&&!stat.startsWith('Z');
    });
  },'all browser group processes stopped',5000);
  group=undefined;proc=undefined;
}
const sockets=new Set();
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,description,ms=15000){
  const end=Date.now()+ms;
  while(Date.now()<end){const value=await fn();if(value)return value;await sleep(100);}
  throw Error('Timed out: '+description);
}
function cdp(url){
  const ws=new WebSocket(url);sockets.add(ws);
  const waiting=new Map(),listeners=new Map();let id=0;
  const ready=new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  ws.addEventListener('message',event=>{
    const m=JSON.parse(String(event.data));
    if(m.id){const p=waiting.get(m.id);if(!p)return;waiting.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);return;}
    const handlers=listeners.get(m.method);if(handlers)for(const handler of handlers)handler(m.params);
  });
  ws.addEventListener('close',()=>{sockets.delete(ws);for(const p of waiting.values()){clearTimeout(p.timer);p.reject(Error('CDP closed'));}waiting.clear();});
  return {
    async call(method,params={},ms=10000){await ready;const n=++id;return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{waiting.delete(n);reject(Error('CDP timeout '+method));},ms);
      waiting.set(n,{resolve,reject,timer});ws.send(JSON.stringify({id:n,method,params}));
    });},
    on(method,handler){const set=listeners.get(method)??new Set();set.add(handler);listeners.set(method,set);return()=>set.delete(handler);},
    close(){ws.close();}
  };
}
async function evaluate(page,expression){
  const r=await page.call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
  if(r.exceptionDetails)throw Error('Browser exception: '+(r.exceptionDetails.exception?.description??r.exceptionDetails.text));
  return r.result.value;
}
let browserCdp,http;
try{
  const started=await startBrowser();browserCdp=started.connection;http=started.http;
  async function page(path='',fixture='checkpointFixture'){
    const {targetId}=await browserCdp.call('Target.createTarget',{url:origin+path});
    const target=await until(async()=>{const list=await (await fetch(http+'/json/list',{signal:AbortSignal.timeout(3000)})).json();return list.find(t=>t.id===targetId&&t.webSocketDebuggerUrl);},'page target');
    const connection=cdp(target.webSocketDebuggerUrl);
    const global='window['+JSON.stringify(fixture)+']';
    await until(()=>evaluate(connection,'Boolean('+global+')'), 'fixture loaded');
    return {connection,targetId,run:(s)=>evaluate(connection,'(async f=>{'+s+'})('+global+')')};
  }
  const a=await page();const b=await page();
  const other=await a.run('return f.other;');
  await a.run('await f.seedV1();return true;');
  const legacy=await a.run('return f.seedV2();');
  const emptyA=await a.run('return f.read(f.owner,f.scope);');
  const emptyB=await b.run('return f.read(f.owner,f.scope);');
  assert.deepEqual(emptyA,{generation:null,checkpoint:null});assert.deepEqual(emptyB,emptyA);
  assert.equal(await a.run('return f.indexSize(f.owner,"fixture");'),1);
  assert.equal(await b.run('return f.indexSize(f.other,"fixture");'),1);
  assert.deepEqual((await b.run('return f.read(f.other);')).checkpoint,legacy);
  assert.equal(await a.run('return f.rejectsV2();'),true);
  const nextA=await a.run('return f.checkpoint(f.owner,f.hash("b"),"offset_a");');
  const nextB=await b.run('return f.checkpoint(f.owner,f.hash("e"),"offset_b");');
  const race=await Promise.all([
    a.run('return f.commit(f.owner,'+JSON.stringify(emptyA)+','+JSON.stringify(nextA)+');'),
    b.run('return f.commit(f.owner,'+JSON.stringify(emptyB)+','+JSON.stringify(nextB)+');')
  ]);
  assert.equal(race.filter(Boolean).length,1);
  const won=await a.run('return f.read(f.owner,f.scope);');
  assert.deepEqual(won.checkpoint,race[0]?nextA:nextB);
  console.log('PASS: v1/v2/v3 upgrade preserves both owners and legacy Recent; old v2 writer refused; independent tabs serialize CAS');

  await a.run('const old=await f.read(f.other,f.scope);if(!await f.commit(f.other,old,f.checkpoint(f.other)))throw Error("other commit");return true;');
  await b.run('await f.clear(f.owner);return true;');
  assert.equal(await a.run('return f.commit(f.owner,'+JSON.stringify(emptyA)+','+JSON.stringify(nextA)+');'),false);
  assert.equal(await a.run('return (await f.read(f.owner,f.scope)).checkpoint;'),null);
  assert.equal((await b.run('return (await f.read(f.other,f.scope)).checkpoint;')).owner,other);
  const fresh=await a.run('return f.read(f.owner,f.scope);');
  assert.notEqual(fresh.generation,emptyA.generation);
  assert.equal(await a.run('return f.commit(f.owner,'+JSON.stringify(fresh)+','+JSON.stringify(nextA)+',false);'),false);
  assert.equal(await a.run('return f.commit(f.owner,'+JSON.stringify(fresh)+','+JSON.stringify(nextA)+');'),true);
  const prior=await b.run('return f.read(f.owner,f.scope);');
  const delta=await b.run('const old=await f.read(f.owner,f.scope);return f.apply(old.checkpoint,{previous:old.checkpoint.revision,revision:f.hash("f"),add:[f.hash("1")],change:[f.hash("c")],remove:[]},f.hub,"offset_delta");');
  assert.equal(delta.offset,'offset_delta');assert.deepEqual(delta.identities,['d'.repeat(64)]);assert.equal(delta.needsRead,true);
  assert.equal(await b.run('return f.commit(f.owner,'+JSON.stringify(prior)+','+JSON.stringify(delta)+');'),true);
  const committed=await a.run('return f.read(f.owner,f.scope);');
  assert.deepEqual(committed.checkpoint,delta);
  await b.run('await f.abortWithdrawal(f.owner);return true;');
  assert.deepEqual(await a.run('return f.read(f.owner,f.scope);'),committed);
  // A stale reset from the pre-delta generation cannot remove the new
  // checkpoint. A matching reset must atomically delete and rotate.
  assert.equal(await a.run('return f.withdraw(f.owner,'+JSON.stringify(prior)+');'),false);
  assert.deepEqual(await b.run('return f.read(f.owner,f.scope);'),committed);
  const otherPrior=await a.run('return f.read(f.other,f.scope);');
  assert.equal(await b.run('return f.withdraw(f.other,'+JSON.stringify(otherPrior)+',false);'),false);
  assert.equal(await b.run('return f.withdraw(f.other,'+JSON.stringify(otherPrior)+');'),true);
  const otherEmpty=await a.run('return f.read(f.other,f.scope);');
  assert.equal(otherEmpty.checkpoint,null);
  assert.notEqual(otherEmpty.generation,otherPrior.generation);
  assert.equal(await a.run('return f.commit(f.other,'+JSON.stringify(otherEmpty)+',f.checkpoint(f.other));'),true);
  // Fresh full-read CAS can replace a captured scope, but a delta cannot.
  const oldScope=await a.run('return f.read(f.owner);');
  const newScope=await a.run('return {...f.checkpoint(f.owner),scope:f.hash("9")};');
  assert.equal(await a.run('return f.commit(f.owner,'+JSON.stringify(oldScope)+','+JSON.stringify(newScope)+');'),false);
  assert.equal(await b.run('return f.fresh(f.owner,'+JSON.stringify(oldScope)+','+JSON.stringify(newScope)+',false);'),false);
  assert.equal(await b.run('return f.fresh(f.owner,'+JSON.stringify(oldScope)+','+JSON.stringify(newScope)+');'),true);
  assert.equal(await a.run('return f.fresh(f.owner,'+JSON.stringify(oldScope)+','+JSON.stringify(delta)+');'),false);
  const newState=await a.run('return f.read(f.owner);');
  assert.deepEqual(newState.checkpoint,newScope);assert.notEqual(newState.generation,oldScope.generation);
  assert.equal(await a.run('return f.fresh(f.owner,'+JSON.stringify(newState)+','+JSON.stringify(delta)+');'),false);
  const back=await b.run('return {...f.checkpoint(f.owner),revision:f.hash("f"),identities:[f.hash("d")]};');
  assert.equal(await b.run('return f.fresh(f.owner,'+JSON.stringify(newState)+','+JSON.stringify(back)+');'),true);
  const refreshed=await a.run('return f.read(f.owner,f.scope);');
  assert.deepEqual(refreshed.checkpoint,back);
  console.log('PASS: fresh scope replacement is atomic; stale writers and delta scope replacement refused');
  console.log('PASS: stale compare-and-delete cannot remove newer checkpoint; matching reset rotates generation');
  console.log('PASS: stale empty state cannot resurrect withdrawal; owner isolation, atomic delta and actual rollback');

  // One selected slot per owner, isolated from Recent; same v2 database.
  const selected=await a.run('return f.readSelected(f.owner);');
  const topic=await a.run('return {...f.checkpoint(f.owner),scope:f.hash("8")};');
  assert.equal(await a.run('return f.freshSelected(f.owner,'+JSON.stringify(refreshed)+','+JSON.stringify(topic)+');'),false);
  assert.equal(await a.run('return f.freshSelected(f.owner,'+JSON.stringify(selected)+','+JSON.stringify(topic)+');'),true);
  const topicState=await b.run('return f.readSelected(f.owner);');
  assert.deepEqual(topicState.checkpoint,topic);
  assert.deepEqual(await b.run('return f.read(f.owner,f.scope);'),refreshed);
  const nextTopic={...topic,scope:'7'.repeat(64)};
  assert.equal(await b.run('return f.deltaSelected(f.owner,'+JSON.stringify(topicState)+','+JSON.stringify(nextTopic)+');'),false);
  assert.equal(await b.run('return f.freshSelected(f.owner,'+JSON.stringify(topicState)+','+JSON.stringify(nextTopic)+');'),true);
  assert.equal(await a.run('return f.withdrawSelected(f.owner,'+JSON.stringify(topicState)+');'),false);
  const both=await a.run('return [await f.read(f.owner),await f.readSelected(f.owner)];');
  assert.deepEqual(both[0].checkpoint,refreshed.checkpoint);assert.deepEqual(both[1].checkpoint,nextTopic);
  const otherSelected=await a.run('return f.readSelected(f.other);');
  assert.equal(await a.run('return f.freshSelected(f.other,'+JSON.stringify(otherSelected)+',f.checkpoint(f.other));'),true);
  console.log('PASS: two bounded slots, cross-slot CAS rejection, selected scope replacement preserves Recent');

  // Stage a deletion and generation rotation, then terminate the entire
  // isolated browser process group without allowing graceful shutdown.
  await a.run('await f.stageCrashWithdrawal(f.owner);return true;');
  await terminateBrowserAbruptly();
  const restarted=await startBrowser();browserCdp=restarted.connection;http=restarted.http;
  const recovered=await page();
  assert.deepEqual(await recovered.run('return f.read(f.owner,f.scope);'),both[0]);
  assert.deepEqual(await recovered.run('return f.readSelected(f.owner);'),both[1]);
  assert.equal((await recovered.run('return (await f.read(f.other,f.scope)).checkpoint;')).owner,other);
  await recovered.run('await f.clearIndex(f.owner);return true;');
  assert.equal(await recovered.run('return (await f.read(f.owner,f.scope)).checkpoint;'),null);
  assert.equal(await recovered.run('return f.indexSize(f.owner,"fixture");'),0);
  assert.equal(await recovered.run('return f.indexSize(f.other,"fixture");'),1);
  assert.equal(await recovered.run('return (await f.readSelected(f.owner)).checkpoint;'),null);
  assert.equal((await recovered.run('return (await f.readSelected(f.other)).checkpoint;')).owner,other);
  console.log('PASS: abrupt browser-process termination rolls back staged withdrawal, recovers committed checkpoint; cleanup is owner-specific');
  console.log('PASS: real browser discovery checkpoint acceptance');

  // Exercise the actual React probe with real callback refs and DOM commits,
  // not merely the pure timing state machine. No production traffic or auth.
  const latency=await page('/feed-latency','feedLatencyFixture');
  await latency.connection.call('Page.bringToFront');
  await until(()=>latency.run('return document.visibilityState==="visible";'),'visible test page');
  const reports=async()=>latency.run('return f.reports();');
  const waitForReport=async(n)=>until(async()=>{const rows=await reports();return rows.length===n?rows[n-1]:null;},'feed latency report '+n,4000);
  const update=async(state)=>latency.run('f.update('+JSON.stringify(state)+');return true;');
  // Start while there is no root, as on the kept Home restore path.
  await update({surface:'home-desktop',scope:'warm',active:true,ready:false,root:false,card:false});
  await sleep(120);
  await update({root:true,card:true});
  await sleep(140);
  assert.equal((await reports()).length,0);
  await update({ready:true});
  const warm=await waitForReport(1);
  assert.equal(warm.outcome,'complete');assert.equal(warm.surface,'home-desktop');
  assert.equal(warm.contentBeforeReady,true);
  assert.ok(warm.firstContentMs>=75&&warm.readyMs-warm.firstContentMs>=75);
  await update({card:false});await update({card:true});await sleep(80);
  assert.equal((await reports()).length,1,'same activation cannot duplicate the sample');
  // Cold path: query ready while a skeleton/wrapper has no real card body.
  await update({surface:'home-mobile',scope:'cold',active:true,ready:false,root:true,card:false});
  await sleep(100);
  await update({ready:true});await sleep(140);
  assert.equal((await reports()).length,1);
  // Add the real marker via DOM mutation without a React state change.
  await latency.run('f.appendCard();return true;');
  const cold=await waitForReport(2);
  assert.equal(cold.outcome,'complete');assert.equal(cold.surface,'home-mobile');
  assert.equal(cold.contentBeforeReady,false);
  assert.ok(cold.firstContentMs-cold.readyMs>=75);
  // Hidden dock: no activation sample even if ready and content are present.
  await update({surface:'spotlight-mobile',scope:'dock',active:false,ready:true,root:false,card:false,committed:true});
  await sleep(100);assert.equal((await reports()).length,2);
  await update({active:true});
  const dock=await waitForReport(3);assert.equal(dock.surface,'spotlight-mobile');assert.equal(dock.outcome,'complete');
  // Desktop Spotlight uses the cleared-item commit signal rather than a root.
  await update({surface:'spotlight-desktop',scope:'filter',active:true,ready:true,committed:false});
  await sleep(140);assert.equal((await reports()).length,3);
  await update({committed:true});
  const filtered=await waitForReport(4);
  assert.equal(filtered.surface,'spotlight-desktop');assert.equal(filtered.contentBeforeReady,false);
  assert.ok(filtered.firstContentMs-filtered.readyMs>=75);
  const all=await reports();
  for(const row of all){
    assert.deepEqual(Object.keys(row).sort(),['contentBeforeReady','firstContentMs','outcome','readyMs','surface'].sort());
    for(const t of [row.readyMs,row.firstContentMs])assert.ok(Number.isFinite(t)&&t>=0&&t%25===0);
  }
  console.log('PASS: real Chromium React latency probe — late kept root, cold DOM mutation, filter gap, hidden dock and once-per-activation');
  console.log(JSON.stringify({event:'atlas.feed_latency.browser_fixture',samples:all}));
  const recovery=await latency.run('return await f.recoveryScenario();');
  assert.deepEqual(recovery,{priorUpdates:16,hiddenRequests:0,foregroundRequests:1,secondRecoveryRequests:1,healthyExtraRequests:0});
  console.log('PASS: actual browser query observers recover after prior successful updates and suspension, share recovery, stop when healthy');
  console.log(JSON.stringify({event:'atlas.fedizen_recovery.browser_fixture',...recovery}));
}finally{
  for(const s of sockets)try{s.close();}catch{}
  server.stop(true);
  if(proc){
    // If group establishment failed, signal only the child we spawned.
    if(group===proc.pid){try{process.kill(-group,'SIGKILL');}catch{}}
    else {try{proc.kill('SIGKILL');}catch{}}
    await Promise.race([proc.exited,sleep(3000)]);
  }
  await rm(profile,{recursive:true,force:true,maxRetries:3});
}
