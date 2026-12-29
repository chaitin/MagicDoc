import test from 'node:test';
import assert from 'node:assert/strict';
import {peerColors, stylePeer} from './peers.js';

test('same-name collaborators with colliding colors keep distinct, matching header and caret colors', () => {
  const people = [{id:'100000aa', name:'林晓'}, {id:'100000bb', name:'林晓'}];
  const colors = peerColors(people);
  const [a,b] = people.map((person, i) => stylePeer({...person, client:String(i)}, colors));
  assert.notEqual(a.color, b.color);
  assert.equal(a.color, colors.get(a.id));
  assert.equal(b.color, colors.get(b.id));
  const md = stylePeer({...people[0], clientID:'new-session'}, colors);
  assert.equal(md.color, a.color);
  assert.notEqual(md.key, a.key);
});

test('anonymous standalone peer has the same fallback color in both editors', () => {
  const colors = peerColors([]);
  const rich = stylePeer({client:'abce23'}, colors);
  const md = stylePeer({clientID:'abce23'}, colors);
  assert.ok(md.color);
  assert.equal(md.color, rich.color);
});
