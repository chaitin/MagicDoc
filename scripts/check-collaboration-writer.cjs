// Load-only client for the independent-line scenario. Run the Studio scheduler
// and apply confirmed steps locally, omitting layout and DOM work. Each writer
// appends only to its own line, so pending text can be rebased at that line's end.
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const Socket = require('ws');
const studio = require('node:module').createRequire(require.resolve('../studio/package.json'));
const {Schema} = studio('@tiptap/pm/model');
const {Step} = studio('@tiptap/pm/transform');
const {ChangeSet, Text} = studio('@codemirror/state');
const schema = new Schema({nodes:{doc:{content:'paragraph+'}, paragraph:{content:'text*'}, text:{}}});

module.exports = async function writer(index, {url, kind, cookies, accounts}) {
  const {scheduleSync} = await import('../studio/src/collaboration/scheduler.js');
  const rich = kind === 'rich', client = randomUUID();
  const initial = cookies.map((_,i) => i+'..');
  let doc = rich ? schema.node('doc',null,initial.map(s => schema.node('paragraph',null,[schema.text(s)])))
    : Text.of(initial);
  const lines = () => rich ? doc.content.content.map(node => node.textContent) : doc.toJSON();
  const samples = [];
  let version = 0, pending = '', flight, closing = false, ready = false;

  function request(write) {
    const at = rich ? doc.content.content.slice(0,index+1).reduce((p,node) => p+node.nodeSize,0)-1
      : doc.line(index+1).to;
    const add = write ? pending : '';
    const head = at+add.length;
    let pos = at;
    if (!rich) {
      const updates = [];
      let length = doc.length;
      for (const ch of add) {
        updates.push({clientID:client, changes:ChangeSet.of({from:pos,insert:ch},length).toJSON()});
        pos += ch.length;
        length += ch.length;
      }
      return {version,updates,cursor:{head,anchor:head,clientID:client}};
    }
    const body = {sync:true,version,client,meta:{},caret:{head}};
    if (add) {
      let next = doc;
      body.steps = [];
      for (const ch of add) {
        const step = {stepType:'replace',from:pos,to:pos,slice:{content:[{type:'text',text:ch}]}};
        next = Step.fromJSON(schema,step).apply(next).doc;
        body.steps.push(step);
        pos += ch.length;
      }
      body.content = next.toJSON();
    }
    return body;
  }

  function receive(result) {
    let remote = false;
    const changes = rich ? result.changes : result.updates;
    for (const batch of changes) {
      const own = (rich ? batch.client : batch.clientID) === client;
      if (!own) remote = true;
      if (rich) {
        for (const item of batch.steps) {
          const res = Step.fromJSON(schema,item).apply(doc);
          assert(!res.failed,res.failed);
          doc = res.doc;
          if (own) pending = pending.slice(item.slice.content[0].text.length);
        }
      } else {
        const change = ChangeSet.fromJSON(batch.changes);
        doc = change.apply(doc);
        if (own) pending = pending.slice(change.newLength-change.length);
      }
      version++;
    }
    if (changes.length) samples.push([Date.now(),lines()]);
    ready = true;
    return {behind:version<result.version,remote};
  }

  const endpoint = new URL(url);
  assert.equal(endpoint.hostname,'127.0.0.1');
  endpoint.protocol = 'ws:';
  endpoint.pathname = '/studio/api/collaboration/'+kind+'/'+endpoint.pathname.split('/').pop();
  endpoint.searchParams.set('account',accounts[index]);
  const ws = new Socket(endpoint,{origin:new URL(url).origin,headers:{Cookie:'test='+cookies[index]}});
  await new Promise((resolve,reject) => { ws.once('open',resolve); ws.once('error',reject); });
  const sync = scheduleSync({
    dirty:() => !!pending, request, receive, connected:() => true, wait:() => {}, pollDelay:() => 6000,
    status:() => {}, conflict:code => assert.fail('access denied '+code),
    disconnected:() => assert.fail('sync failed for writer '+index),
    exchange:body => new Promise(resolve => {
      assert(!flight);
      flight = resolve;
      ws.send(JSON.stringify({...body,stream:true}));
    }),
  });
  ws.on('message', data => {
    const packet = JSON.parse(data);
    if (packet.type) {
      sync.wake(packet.type === 'changed' && packet.status === 200 ? packet : packet.type);
    } else {
      assert.equal(packet.status,200);
      const done = flight;
      flight = null;
      done(packet.body);
    }
  });
  ws.on('close', () => { if (!closing) assert.fail('lost connection for writer '+index); });
  return {
    samples, ready:() => ready, lines,
    press(ch) { pending += ch; sync.changed(); },
    close() { closing = true; sync.stop(); ws.close(); },
  };
};
