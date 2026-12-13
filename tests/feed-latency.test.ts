import {readFileSync} from 'node:fs';
import {expect,test} from 'bun:test';
import {createFeedLatencySample,FEED_LATENCY_MAX_MS} from '../src/lib/feed-latency';
test('local timing separates first content from data readiness and emits only one redacted sample',()=>{
  const sample=createFeedLatencySample('home-desktop',100);
  expect(sample.observe(110,{ready:false,content:true})).toBeNull();
  expect(sample.observe(524,{ready:true,content:true})).toEqual({surface:'home-desktop',readyMs:425,firstContentMs:25,contentBeforeReady:true,outcome:'complete'});
  expect(sample.observe(1000,{ready:true,content:true})).toBeNull();
});
test('records filtering/commit gap and timeout without inventing readiness',()=>{
  const sample=createFeedLatencySample('spotlight-mobile',0);
  expect(sample.observe(500,{ready:true,content:false})).toBeNull();
  expect(sample.observe(800,{ready:true,content:true})).toEqual({surface:'spotlight-mobile',readyMs:500,firstContentMs:800,contentBeforeReady:false,outcome:'complete'});
  const late=createFeedLatencySample('home-mobile',5);
  expect(late.observe(4,{ready:true,content:true})).toBeNull();
  expect(late.observe(5+FEED_LATENCY_MAX_MS+20,{ready:true,content:true})).toEqual({surface:'home-mobile',readyMs:null,firstContentMs:null,contentBeforeReady:false,outcome:'timeout'});
});

test('late kept-root commit before fresh readiness is included without restarting the activation clock',()=>{
  const sample=createFeedLatencySample('home-mobile',100);
  expect(sample.observe(100,{ready:false,content:false})).toBeNull();
  expect(sample.observe(150,{ready:false,content:true})).toBeNull();
  expect(sample.observe(600,{ready:true,content:true})?.firstContentMs).toBe(50);
  const hook=readFileSync('src/components/social/useFeedLatencyProbe.ts','utf8');
  expect(hook).toContain('if(root)root.current=element;if(enabled)setNode(element)');
  expect(hook).toContain('[surface,scope,active,ready,committed,node,enabled]');
  for(const path of ['src/components/social/FedizenFeed.tsx','src/components/f7/FedizenMobile.tsx']){
    expect(readFileSync(path,'utf8')).toContain('ref={latencyRoot}');
  }
});
