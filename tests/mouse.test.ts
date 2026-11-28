/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { IndependentMouse, type MouseSeat } from '../src/mouse.ts';

function fixture(overrides: Partial<MouseSeat> = {}) {
  const events: string[] = [];
  const seat: MouseSeat = {
    closed:false,
    validatePoint() {},
    async move(x,y) { events.push(`move ${x},${y}`); },
    async button(button,down) { events.push(`${button} ${down}`); },
    async wheel(delta) { events.push(`wheel ${delta}`); },
    async dispose() { events.push('close'); }, ...overrides,
  };
  return { events, mouse:new IndependentMouse({ async begin() { events.push('open'); return seat; } }) };
}
const drag = { action:'mouse',gesture:'drag',x:-10,y:0,toX:50,toY:60,durationMs:50 } as const;
test('invalid drag destination is rejected before any movement or button press', async () => {
  const f = fixture({validatePoint(x) { if (x === drag.toX) throw Error('out of bounds'); }});
  await assert.rejects(f.mouse.perform(drag,new AbortController().signal), /本次手势尚未提交/);
  assert.deepEqual(f.events,['open','close']);
});
test('an idle disconnect is reported before a replacement seat can receive a gesture', async () => {
  let disconnected = false;
  const events: string[] = [];
  const seat: MouseSeat = {get closed() { return disconnected; },validatePoint() {},
    async move() { events.push('move'); },async button() {},async wheel() {},async dispose() {}};
  const mouse = new IndependentMouse({async begin() { events.push('open'); return seat; }});
  const move = {action:'mouse',gesture:'move',x:1,y:2} as const;
  await mouse.perform(move,new AbortController().signal);
  disconnected = true;
  await assert.rejects(mouse.perform(move,new AbortController().signal), /已断开/);
  assert.deepEqual(events,['open','move']);
});
test('drag reaches both endpoints with the virtual button held, then releases it', async () => {
  const {mouse,events} = fixture();
  const result = await mouse.perform(drag,new AbortController().signal);
  assert.equal(result.status,'submitted');
  assert.deepEqual(events.slice(0,3),['open','move -10,0','left true']);
  assert.deepEqual(events.slice(-2),['move 50,60','left false']);
  await mouse.close();
});
test('cancellation after button down sends only cleanup through the original seat', async () => {
  const controller = new AbortController();
  const f = fixture({async button(_button,down,signal) {
    f.events.push(down?'down':'up');
    if (down) controller.abort(); else assert.equal(signal.aborted,false);
  }});
  await assert.rejects(f.mouse.perform(drag,controller.signal), /中断/);
  assert.deepEqual(f.events,['open','move -10,0','down','up','close']);
});
test('lost button acknowledgement does not replay the gesture or conceal a failed release', async () => {
  const f = fixture({async button(_button,down) {
    f.events.push(down?'down':'up'); throw new Error('private transport details');
  }});
  await assert.rejects(f.mouse.perform(drag,new AbortController().signal),
    (e:Error) => /未确认按键已松开/.test(e.message) && !e.message.includes('private transport'));
  assert.deepEqual(f.events,['open','move -10,0','down','up','close']);
});
