// node --test scripts/check-collaboration-scheduler.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {scheduleSync} from '../studio/src/collaboration/scheduler.js';

async function setup(t, shared = false) {
  t.mock.timers.enable({apis:['setTimeout','Date'], now:0});
  t.mock.method(performance,'now',Date.now);
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const messages = [], received = [], states = [];
  // Remote edits advance the wire version without confirming local edits.
  let edits = 0, ack = 0, version = 0, send = async () => ({shared});
  const scheduler = scheduleSync({
    status:value=>states.push(value),
    wait:async()=>{}, connected:()=>true, pollDelay:()=>6000,
    dirty:()=>edits !== ack,
    disconnected:()=>{},
    conflict:()=>states.push('conflict'),
    request:write=>({version, through:write ? edits : ack, write}),
    exchange:async body=>{ messages.push(body); return await send(body) ?? {}; },
    receive:(result,body)=>{
      version = result.version ?? version + Number(body.write);
      ack = result.ack ?? body.through;
      received.push(body);
      return {remote:result.remote, behind:result.behind};
    },
  });
  t.after(scheduler.stop);
  await advance(0);
  messages.length = received.length = 0;
  return {scheduler, advance, states, messages, received,
    edit:()=>{edits++;scheduler.changed();}, respond:fn=>{send=fn;}};
}

test('cursor updates and incoming pushes do not flush a partial word or delay its deadline', async t=>{
  const {scheduler,edit,advance,messages}=await setup(t);
  scheduler.cursor();
  await advance(60);
  edit();
  await advance(59);
  assert.equal(messages.length,0);
  await advance(1);
  edit();
  scheduler.wake('changed');
  await advance(0);
  await advance(79);
  assert.deepEqual(messages.map(m=>m.write),[false]); // Only the explicit change hint requires a read.
  await advance(1);
  assert.deepEqual(messages.at(-1),{version:0,through:2,write:true});
});

test('a pending write carries cursor updates without a separate presence read', async t=>{
  const {scheduler,edit,advance,messages}=await setup(t);
  await advance(180);
  edit();
  scheduler.cursor();
  scheduler.wake('presence');
  await advance(79);
  assert.deepEqual(messages,[]);
  await advance(1);
  await advance(500);
  assert.deepEqual(messages,[{version:0,through:1,write:true}]);
});

test('a push during a poll is either covered or applied from its confirmed base', async t=>{
  const {scheduler,advance,messages,respond,received}=await setup(t);
  let release;
  respond(()=>new Promise(resolve=>{release=resolve;}));
  for (const [from,version] of [[0,1],[2,3]]) {
    scheduler.wake('changed');
    await advance(0);
    scheduler.wake({from,body:{version}});
    release({version:from || 1});
    await advance(0);
    await advance(0);
  }
  assert.equal(messages.length,2);
  assert.deepEqual(received.map(m=>m.version),[0,1,2]);
});

test('an overlapping reconnect still forces a read even if a push is covered', async t=>{
  const {scheduler,advance,messages,respond}=await setup(t);
  let release;
  respond(()=>new Promise(resolve=>{release=resolve;}));
  scheduler.wake('changed');
  await advance(0);
  scheduler.wake();
  scheduler.wake({from:0,body:{version:1}});
  respond(async()=>({version:1}));
  release({version:1});
  await advance(0);
  await advance(0);
  assert.deepEqual(messages.map(m=>m.version),[0,1]);
});

test('continuous input gets a bounded wait, followed by a fresh trailing batch', async t=>{
  const {edit,advance,messages}=await setup(t);
  for(let i=0;i<6;i++){ edit();await advance(30); }
  assert.deepEqual(messages,[{version:0,through:6,write:true}]);
  edit();
  await advance(300);
  assert.equal(messages[1].through,7);
});

test('flush drains later edits after a lost acknowledgement using the original body exactly once', async t=>{
  const {scheduler,respond,edit,advance,messages,states}=await setup(t);
  edit();
  respond(async()=>{throw Error('offline')});
  await advance(300);
  assert.equal(states.at(-1),'未保存');
  let release;
  respond(()=>new Promise(resolve=>{release=resolve;}));
  const done=scheduler.flush();
  await advance(0);
  edit();
  await advance(500);
  assert.equal(messages.length,2);
  assert.equal(messages[1],messages[0]);
  respond(async()=>{});
  release();
  await advance(0);
  await advance(0);
  assert.equal(await done,true);
  assert.equal(messages[2].through,2);
  assert.equal(states.at(-1),'已保存');
});

test('composition defers both remote dispatch and local writes until commit',async t=>{
  const {scheduler,edit,advance,respond,received,messages}=await setup(t);
  let release;
  respond(()=>new Promise(resolve=>{release=resolve;}));
  scheduler.wake('changed');
  await advance(0);
  scheduler.composition(true);
  edit();
  release();
  await advance(1500);
  assert.equal(received.length,0);
  assert.equal(messages.length,1);
  respond(async()=>{});
  scheduler.composition(false);
  await advance(0);
  await advance(0);
  assert.deepEqual(received.map(m=>m.write),[false,true]);
});

test('a second composition can start before a queued remote reply resumes', async t=>{
  const {scheduler,edit,advance,respond,received,messages}=await setup(t);
  let release;
  respond(()=>new Promise(resolve=>{release=resolve;}));
  scheduler.wake('changed');
  await advance(0);
  scheduler.composition(true);
  edit();
  release({version:3,remote:true});
  await advance(100);
  scheduler.composition(false);
  scheduler.composition(true); // Same task, before the promise continuation.
  edit();
  await advance(1000);
  assert.deepEqual(received,[]);
  assert.equal(messages.length,1);
  respond(async()=>({version:4}));
  scheduler.composition(false);
  await advance(0);
  await advance(0);
  assert.deepEqual(received,[messages[0],{version:3,through:2,write:true}]);
});

test('a turn that expires during composition is reacquired before building a write', async t=>{
  const {scheduler,edit,advance,respond,received,messages}=await setup(t,true);
  let release;
  respond(()=>new Promise(resolve=>{release=resolve;}));
  edit();
  await advance(80);
  assert.equal(messages[0].turn,true);
  scheduler.composition(true);
  edit();
  scheduler.wake({from:1,body:{version:2,remote:true}});
  release({version:1,remote:true,shared:true});
  await advance(500);
  assert.deepEqual(received,[]);
  assert.equal(messages.length,1);
  respond(async body=>body.turn ? {version:2,remote:true,shared:true} : {version:3});
  scheduler.composition(false);
  await advance(0);
  assert.deepEqual(messages[1],messages[0]);
  assert.deepEqual(messages[2],{version:2,through:2,write:true});
  assert.equal(received.length,2);
});

test('a stale write after composition rebases instead of confirming the unsent text', async t=>{
  const {scheduler,edit,advance,respond,messages,states}=await setup(t);
  scheduler.composition(true);
  edit();
  scheduler.wake({from:0,body:{version:1,remote:true}});
  await advance(200);
  assert.deepEqual(messages,[]);
  // The write deadline passed during IME. The server returns the other
  // author's edits and no acknowledgement for our stale snapshot.
  respond(async()=>({version:1,remote:true,ack:0}));
  scheduler.composition(false);
  await advance(0);
  assert.deepEqual(messages,[{version:0,through:1,write:true}]);
  assert.equal(states.at(-1),'正在保存');
  respond(async()=>({version:2}));
  await advance(0);
  assert.deepEqual(messages[1],{version:1,through:1,write:true});
  assert.equal(states.at(-1),'已保存');
});

test('an offline retry drains edits made during composition after the original ACK', async t=>{
  const {scheduler,edit,advance,respond,received,messages,states}=await setup(t,true);
  respond(async()=>{throw Error('lost ACK');});
  edit();
  assert.equal(await scheduler.flush(),false);
  scheduler.composition(true);
  edit();
  scheduler.wake({from:0,body:{version:1}});
  assert.equal(await scheduler.flush(),false);
  await advance(2500);
  assert.equal(messages.length,1);
  let release;
  respond(()=>new Promise(resolve=>{release=resolve;}));
  scheduler.composition(false);
  await advance(0);
  assert.equal(messages[1],messages[0]);
  const saved=scheduler.flush();
  scheduler.composition(true);
  edit();
  release({version:1,shared:true});
  await advance(500);
  assert.deepEqual(received,[]);
  assert.equal(messages.length,2);
  respond(async()=>({version:2}));
  scheduler.composition(false);
  await advance(0);
  await advance(0);
  assert.deepEqual(messages[2],{version:1,through:3,write:true});
  assert.equal(await saved,true);
  assert.equal(states.at(-1),'已保存');
});

test('a clean flush reads and stop discards its late reply', async t=>{
  const {scheduler,advance,respond,received,messages}=await setup(t);
  let release;
  respond(()=>new Promise(resolve=>{release=resolve;}));
  assert.equal(await scheduler.flush(),true);
  await advance(0);
  assert.deepEqual(messages,[{version:0,through:0,write:false}]);
  scheduler.stop();
  release({version:1,remote:true});
  scheduler.wake('changed');
  await advance(10000);
  assert.deepEqual(received,[]);
  assert.equal(messages.length,1);
  assert.equal(await scheduler.flush(),false);
});

test('stop releases all save waiters even with an ACK held by the IME', async t=>{
  const {scheduler,edit,advance,respond,received,messages}=await setup(t);
  let release;
  respond(()=>new Promise(resolve=>{release=resolve;}));
  edit();
  const done=scheduler.flush();
  assert.equal(scheduler.flush(),done);
  await advance(0);
  scheduler.composition(true);
  release({version:1});
  await advance(0);
  scheduler.stop();
  assert.equal(await done,false);
  scheduler.composition(false);
  await advance(10000);
  assert.deepEqual(received,[]);
  assert.equal(messages.length,1);
});

test('access revoked stops retries and leaves the draft unconfirmed',async t=>{
  const {scheduler,edit,advance,respond,received,messages,states}=await setup(t);
  respond(async()=>{throw Object.assign(Error(),{status:403})});
  edit();
  await advance(300);
  await advance(10000);
  assert.equal(await scheduler.flush(),false);
  assert.equal(messages.length,1);
  assert.equal(received.length,0);
  assert.equal(states.at(-1),'conflict');
});

test('a matching push needs no poll and a gap is pulled from the confirmed base',async t=>{
  const {scheduler,advance,messages,received}=await setup(t);
  scheduler.wake({from:0,body:{}});
  await advance(0);
  assert.equal(messages.length,0);
  assert.equal(received.length,1);
  scheduler.wake({from:2,body:{}});
  await advance(0);
  assert.deepEqual(messages,[{version:0,through:0,write:false}]);
});

test('preflight rebuilds from current edits and never replaces a lost ACK retry',async t=>{
  const {scheduler,respond,edit,advance,messages}=await setup(t,true);
  edit();
  respond(async body=>{
    if(body.turn){edit();return {shared:true};}
    throw Error('offline');
  });
  await advance(80);
  assert.equal(messages.length,2);
  assert.equal(messages[0].turn,true);
  assert.equal(messages[1].through,2);
  respond(async()=>({shared:true}));
  const done=scheduler.flush();
  await advance(0);
  assert.equal(await done,true);
  assert.equal(messages[2],messages[1]);
});
