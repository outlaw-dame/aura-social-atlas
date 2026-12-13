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
