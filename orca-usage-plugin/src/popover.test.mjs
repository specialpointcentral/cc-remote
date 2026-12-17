import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createPopover } from './popover.mjs';

/** A popover process as usage-popover.swift is: hidden at first, a toggle line shows or hides it, and it says which. */
function fakeChild() {
  const child = new EventEmitter();
  child.lines = [];
  child.visible = false;
  child.killed = false;
  child.stdout = new PassThrough();
  child.stdin = new Writable({
    write(chunk, encoding, done) {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const message = JSON.parse(line);
        child.lines.push(message);
        if (message.type === 'toggle') {
          child.visible = !child.visible;
          child.stdout.write(`{"event":"${child.visible ? 'shown' : 'hidden'}"}\n`);
        }
      }
      done();
    },
  });
  child.kill = () => { child.killed = true; child.emit('exit', 0); return true; };
  return child;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('starts hidden ahead of a click, keeps its state current, and a click only shows it', async () => {
  const child = fakeChild();
  let launches = 0;
  const actions = [];
  const popover = createPopover(async () => { launches++; return child; }, (action) => actions.push(action));
  popover.update({ rows: [{ label: 'Fable', used: 42 }] });
  await popover.warm();
  // Sent the state it had before it ran, and it isn't shown.
  assert.deepEqual(child.lines, [{ type: 'state', state: { rows: [{ label: 'Fable', used: 42 }] } }]);
  assert.equal(popover.isOpen(), false);
  popover.update({ rows: [{ label: 'Fable', used: 43 }] });
  // The same state again isn't sent again.
  popover.update({ rows: [{ label: 'Fable', used: 43 }] });
  assert.equal(child.lines.length, 2);
  await popover.toggle({ rows: [{ label: 'Fable', used: 43 }] });
  await tick();
  assert.equal(launches, 1);
  assert.deepEqual(child.lines.at(-1), { type: 'toggle' });
  assert.equal(popover.isOpen(), true);
  assert.deepEqual(actions, ['shown']);
  // The buttons: refresh, cc-remote's update and the remote claude's; anything else isn't passed on.
  child.stdout.write('{"action":"refresh"}\n{"action":"update"}\n{"action":"host-claude-update"}\n{"action":"rm -rf"}\n{"event":"rm"}\n');
  assert.deepEqual(actions, ['shown', 'refresh', 'update', 'host-claude-update']);
  // A second click hides it, and the process stays for the next.
  await popover.toggle({ rows: [] });
  await tick();
  assert.equal(popover.isOpen(), false);
  assert.equal(child.killed, false);
  assert.deepEqual(child.lines.at(-2), { type: 'state', state: { rows: [] } });
  popover.stop();
  assert.equal(child.killed, true);
});

test('a click with nothing running starts it and shows it, with the click\'s state first', async () => {
  const child = fakeChild();
  const popover = createPopover(async () => child, () => {});
  await popover.toggle({ rows: [{ label: '5 小时会话', used: 7 }] });
  await tick();
  assert.deepEqual(child.lines, [{ type: 'state', state: { rows: [{ label: '5 小时会话', used: 7 }] } }, { type: 'toggle' }]);
  assert.equal(popover.isOpen(), true);
  popover.stop();
});

test('clicks while it starts show it once it runs, rather than toggling it back and forth', async () => {
  let finish;
  const child = fakeChild();
  const popover = createPopover(() => new Promise((resolve) => { finish = resolve; }), () => {});
  const warming = popover.warm();
  const first = popover.toggle({ rows: [] });
  const second = popover.toggle({ rows: [] });
  finish(child);
  await Promise.all([warming, first, second]);
  await tick();
  assert.equal(child.lines.filter((m) => m.type === 'toggle').length, 1);
  assert.equal(popover.isOpen(), true);
  popover.stop();
});

test('a process that exits is started again by the next click', async () => {
  const children = [fakeChild(), fakeChild()];
  let launches = 0;
  const popover = createPopover(async () => children[launches++], () => {});
  await popover.warm();
  children[0].emit('exit', 1);
  await popover.toggle({ rows: [] });
  await tick();
  assert.equal(launches, 2);
  assert.equal(popover.isOpen(), true);
  popover.stop();
});

test('a failure to start is the click\'s, and the next click tries again', async () => {
  let fail = true;
  const child = fakeChild();
  const popover = createPopover(async () => { if (fail) throw new Error('no swiftc'); return child; }, () => {});
  await assert.rejects(popover.warm(), /no swiftc/);
  await assert.rejects(popover.toggle({ rows: [] }), /no swiftc/);
  fail = false;
  await popover.toggle({ rows: [] });
  await tick();
  assert.equal(popover.isOpen(), true);
  popover.stop();
});

test('does not leave a popover running if the plugin stops during startup', async () => {
  let finish;
  const child = fakeChild();
  const popover = createPopover(() => new Promise((resolve) => { finish = resolve; }), () => {});
  const opening = popover.toggle({ rows: [] });
  popover.stop();
  finish(child);
  await opening;
  assert.equal(child.killed, true);
  assert.equal(popover.isOpen(), false);
});
