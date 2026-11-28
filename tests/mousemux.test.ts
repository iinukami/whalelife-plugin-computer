/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MouseMuxClient, type MouseMuxSocket } from '../src/mousemux.ts';

type Frame = Record<string, unknown> & { type: string };
type Handler = (message: Frame, socket: FakeSocket) => boolean | void;
const pair = { hwid_ms: 0x3000, hwid_kb: 0x3001 };
const signal = () => new AbortController().signal;

/** No sockets, desktop APIs, subprocesses or user files are used by this fixture. */
class FakeSocket extends EventTarget implements MouseMuxSocket {
  readyState = 0;
  sent: Frame[] = [];
  closeCount = 0;
  handler?: Handler;
  constructor(handler?: Handler) {
    super(); this.handler = handler;
    queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.dispatchEvent(new Event('open')); } });
  }
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    assert.equal(this.readyState, 1);
    assert.equal(typeof data, 'string');
    const message = JSON.parse(data as string) as Frame;
    this.sent.push(message);
    queueMicrotask(() => {
      if (this.readyState !== 1 || this.handler?.(message, this)) return;
      this.respond(message);
    });
  }
  emit(message: Record<string, unknown>) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })); }
  respond(message: Frame) {
    const type = message.type;
    // Exercise notifications arriving before their request ACK.
    if (type === 'server.info.request.A2M') this.emit({ type: 'server.info.notify.M2A', version: '3.0.19', protocol_version: '2.2.45' });
    if (type === 'server.mode.request.A2M') this.emit({ type: 'server.mode.notify.M2A', mode: ['multiplex', 'multi-keyboard'] });
    if (type === 'screen.list.request.A2M') this.emit({ type: 'screen.list.notify.M2A', virtual: { x: -100, y: 0, w: 300, h: 100 },
      screens: [{ x: -100, y: 0, w: 100, h: 100 }, { x: 100, y: 0, w: 100, h: 100 }] });
    if (type === 'user.list.request.A2M') this.emit({ type: 'user.list.notify.M2A', users: [{ id: 1, devices: [{ hwid: 0x123, type: 'mouse' }] }] });
    if (type === 'user.create.request.A2M') this.emit({ type: 'user.create.notify.M2A', ...pair });
    if (type === 'user.dispose.request.A2M') this.emit({ type: 'user.dispose.notify.M2A', ...pair });
    this.emit({ type, ok: true, ...(type === 'user.hwid.request.A2M' ? pair : {}) });
  }
  close() { this.closeCount++; this.readyState = 3; this.dispatchEvent(new Event('close')); }
}
function fixture(handler?: Handler, timeoutMs = 100) {
  const socket = new FakeSocket(handler);
  const urls: string[] = [];
  const client = new MouseMuxClient({ socketFactory(url) { urls.push(url); return socket; }, timeoutMs });
  return { socket, urls, client };
}
function inputs(socket: FakeSocket) { return socket.sent.filter(row => row.type.startsWith('pointer.')); }

test('allocates a server seat on the fixed loopback endpoint and sends only its mouse HWID', async () => {
  const { client, socket, urls } = fixture();
  const seat = await client.begin(signal());
  assert.deepEqual(urls, ['ws://127.0.0.1:41001']);
  await seat.move(-100, 0, signal());
  for (const button of ['left', 'right', 'middle'] as const) {
    await seat.button(button, true, signal()); await seat.button(button, false, signal());
  }
  await seat.wheel(-120, signal());
  assert.deepEqual(inputs(socket), [
    { type: 'pointer.motion.request.A2M', hwid: pair.hwid_ms, x: -100, y: 0 },
    ...[1, 2, 4, 8, 16, 32].map(button => ({ type: 'pointer.button.request.A2M', hwid: pair.hwid_ms, button })),
    { type: 'pointer.wheel.request.A2M', hwid: pair.hwid_ms, delta: -120, horizontal: false },
  ]);
  await seat.dispose();
  assert.equal(seat.closed, true);
  assert.deepEqual(socket.sent.slice(-2), [
    { type: 'user.dispose.request.A2M', ...pair },
    { type: 'client.logout.request.A2M', appName: 'WhaleLife Computer', reason: 'release' },
  ]);
  await seat.dispose();
  assert.equal(socket.closeCount, 1);
});

test('startup and actions require ACKs; a notification alone is not success', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'user.create.request.A2M') { socket.emit({ type: 'user.create.notify.M2A', ...pair }); return true; }
  }, 20);
  await assert.rejects(f.client.begin(signal()), /不确定|未确认/);
  assert.equal(inputs(f.socket).length, 0);
  assert.equal(f.socket.closeCount, 1);
});

test('creation also requires the matching server notification after its ACK', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'user.create.request.A2M') {
      socket.emit({ type: message.type, ok: true });
      socket.emit({ type: 'user.create.notify.M2A', hwid_ms: 0x3010, hwid_kb: 0x3011 });
      return true;
    }
  }, 20);
  await assert.rejects(f.client.begin(signal()), /不确定|未确认/);
  assert.equal(inputs(f.socket).length, 0);
});

for (const ids of [
  { hwid_ms: 0x123, hwid_kb: 0x3001 },
  { hwid_ms: 0x3000, hwid_kb: 0x123 },
  { hwid_ms: 0x3400, hwid_kb: 0x3401 },
  { hwid_ms: 0x3000, hwid_kb: 0x3000 },
  { hwid_ms: 0x3000 + 0.5, hwid_kb: 0x3001 },
]) test(`rejects unsafe allocated IDs ${JSON.stringify(ids)}`, async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'user.hwid.request.A2M') { socket.emit({ type: message.type, ok: true, ...ids }); return true; }
  });
  await assert.rejects(f.client.begin(signal()), /协议/);
  assert.equal(f.socket.sent.some(row => row.type === 'user.create.request.A2M'), false);
  assert.equal(inputs(f.socket).length, 0);
});

test('never adopts an already registered virtual device', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'user.list.request.A2M') {
      socket.emit({ type: 'user.list.notify.M2A', users: [{ devices: [{ hwid: pair.hwid_ms }] }] });
      socket.emit({ type: message.type, ok: true }); return true;
    }
  });
  await assert.rejects(f.client.begin(signal()), /协议/);
  assert.equal(f.socket.sent.some(row => row.type === 'user.create.request.A2M'), false);
});

test('mixed ownership notification retires the connection without targeting the foreign pair', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'user.create.request.A2M') {
      socket.emit({ type: 'user.create.notify.M2A', hwid_ms: pair.hwid_ms, hwid_kb: 0x3011 }); return true;
    }
  });
  await assert.rejects(f.client.begin(signal()), /协议|未确认/);
  assert.equal(inputs(f.socket).length, 0);
  assert.equal(f.socket.sent.some(row => row.type === 'user.dispose.request.A2M'), false);
});

test('requires Multiplex without sending a mode change', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'server.mode.request.A2M') {
      socket.emit({ type: 'server.mode.notify.M2A', mode: ['switched'] });
      socket.emit({ type: message.type, ok: true }); return true;
    }
  });
  await assert.rejects(f.client.begin(signal()), /Multiplex/);
  assert.equal(f.socket.sent.some(row => row.type.includes('.set.') || row.type === 'user.hwid.request.A2M'), false);
});

test('negative coordinates work while monitor gaps, edges, fractional and non-finite points are rejected', async () => {
  const f = fixture(); const seat = await f.client.begin(signal());
  for (const [x, y] of [[0, 0], [200, 0], [-101, 0], [-1, 100], [-1.5, 0], [NaN, 0], [Infinity, 0]]) {
    await assert.rejects(seat.move(x, y, signal()), /范围/);
  }
  assert.equal(inputs(f.socket).length, 0);
  await seat.move(199, 99, signal()); await seat.dispose();
});

test('button and wheel need an acknowledged position and cannot encode unsupported values', async () => {
  const f = fixture(); const seat = await f.client.begin(signal());
  await assert.rejects(seat.button('left', true, signal()), /协议/);
  await assert.rejects(seat.wheel(120, signal()), /协议/);
  await seat.move(-1, 0, signal());
  for (const delta of [32768, -32769, 1.5, Infinity]) await assert.rejects(seat.wheel(delta, signal()), /协议/);
  assert.equal(inputs(f.socket).length, 1);
  await seat.dispose();
});

test('serializes concurrent requests without guessing correlation IDs', async () => {
  let pendingMove: Frame | undefined;
  const f = fixture((message) => {
    if (message.type === 'pointer.motion.request.A2M' && !pendingMove) { pendingMove = message; return true; }
  });
  const seat = await f.client.begin(signal());
  const first = seat.move(-1, 1, signal());
  const second = seat.move(-2, 2, signal());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inputs(f.socket).length, 1);
  f.socket.emit({ type: pendingMove!.type, ok: true });
  await Promise.all([first, second]);
  assert.equal(inputs(f.socket).length, 2);
  await seat.dispose();
});

test('an uncertain input timeout closes the seat and never retries or reuses a late ACK', async () => {
  const f = fixture(message => message.type === 'pointer.button.request.A2M', 20);
  const seat = await f.client.begin(signal()); await seat.move(-1, 0, signal());
  await assert.rejects(seat.button('left', true, signal()), /不确定/);
  f.socket.emit({ type: 'pointer.button.request.A2M', ok: true });
  await assert.rejects(seat.button('left', false, signal()), /未确认/);
  await assert.rejects(seat.dispose(), /未确认/);
  assert.equal(inputs(f.socket).filter(row => row.type === 'pointer.button.request.A2M').length, 1);
  assert.equal(seat.closed, true);
});

test('abort after sending input records uncertainty and closes without replay', async () => {
  const controller = new AbortController();
  const f = fixture(message => { if (message.type === 'pointer.motion.request.A2M') { controller.abort(); return true; } });
  const seat = await f.client.begin(signal());
  await assert.rejects(seat.move(-1, 0, controller.signal), /不确定/);
  assert.equal(inputs(f.socket).length, 1);
  await assert.rejects(seat.dispose(), /未确认/);
});

test('pre-aborted begin never constructs any socket', async () => {
  let calls = 0;
  const client = new MouseMuxClient({ socketFactory() { calls++; throw new Error('unreachable'); } });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(client.begin(controller.signal)); assert.equal(calls, 0);
});

test('NACK is not success, hides remote error text and still permits owned cleanup', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'pointer.button.request.A2M' && message.button === 1) {
      socket.emit({ type: message.type, ok: false, error: 'remote private contents' }); return true;
    }
  });
  const seat = await f.client.begin(signal()); await seat.move(-1, 0, signal());
  await assert.rejects(seat.button('left', true, signal()), (error: Error) => /拒绝/.test(error.message) && !error.message.includes('private'));
  await seat.dispose();
  assert.deepEqual(inputs(f.socket).map(row => row.button).filter(Boolean), [1, 2]);
});

test('releases held buttons before dispose and requires disposal notification plus ACK', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'user.dispose.request.A2M') { socket.emit({ type: message.type, ok: true }); return true; }
  }, 20);
  const seat = await f.client.begin(signal()); await seat.move(-1, 0, signal());
  await seat.button('middle', true, signal());
  await assert.rejects(seat.dispose(), /不确定/);
  assert.deepEqual(f.socket.sent.slice(-2), [
    { type: 'pointer.button.request.A2M', hwid: pair.hwid_ms, button: 32 },
    { type: 'user.dispose.request.A2M', ...pair },
  ]);
});

test('mode or screen changes block fresh input but preserve original-seat release', async () => {
  for (const message of [
    { type: 'server.mode.notify.M2A', mode: ['switched'] },
    { type: 'screen.change.notify.M2A', screens: [] },
  ]) {
    const f = fixture(); const seat = await f.client.begin(signal());
    await seat.move(-1, 0, signal()); await seat.button('right', true, signal());
    f.socket.emit(message);
    await assert.rejects(seat.move(-2, 0, signal()), /改变/);
    await assert.rejects(seat.wheel(120, signal()), /改变/);
    await seat.button('right', false, signal());
    await seat.dispose();
    assert.deepEqual(inputs(f.socket).map(row => row.button).filter(Boolean), [4, 8]);
  }
});

test('keepalive and unrelated users do not change ownership', async () => {
  const f = fixture(); const seat = await f.client.begin(signal());
  f.socket.emit({ type: 'server.ping.notify.M2A' });
  f.socket.emit({ type: 'pointer.motion.notify.M2A', hwid: 0x123, x: 0, y: 0 });
  f.socket.emit({ type: 'user.dispose.notify.M2A', hwid_ms: 0x3010, hwid_kb: 0x3011 });
  await seat.move(-1, 0, signal()); await seat.dispose();
  assert.equal(f.socket.sent.some(row => row.type === 'client.pong.request.A2M'), true);
  assert.equal(inputs(f.socket).every(row => row.hwid === pair.hwid_ms), true);
});

test('malformed, unsolicited and cross-device ACKs retire the socket', async () => {
  for (const bad of [
    { type: 'pointer.motion.request.A2M', ok: true },
    { type: 'screen.list.notify.M2A', screens: [{ x: 0, y: 0, w: -1, h: 1 }] },
    { type: 'server.shutdown.notify.M2A' },
  ]) {
    const f = fixture(); const seat = await f.client.begin(signal());
    f.socket.emit(bad);
    await assert.rejects(seat.move(-1, 0, signal()));
    await assert.rejects(seat.dispose(), /未确认/);
    assert.equal(inputs(f.socket).length, 0);
  }
  const f = fixture((message, socket) => {
    if (message.type === 'pointer.motion.request.A2M') { socket.emit({ type: message.type, ok: true, hwid: 0x123 }); return true; }
  });
  const seat = await f.client.begin(signal());
  await assert.rejects(seat.move(-1, 0, signal()), /协议/);
  await assert.rejects(seat.dispose(), /未确认/);
});

test('transport loss never reports successful disposal', async () => {
  const f = fixture(); const seat = await f.client.begin(signal());
  f.socket.close();
  await assert.rejects(seat.dispose(), /未确认/);
  assert.equal(inputs(f.socket).length, 0);
});

test('own changed disposal/remap or split inventory immediately retires device authority', async () => {
  for (const message of [
    { type: 'user.changed.notify.M2A', action: 'dispose', userId: 77, ...pair },
    { type: 'user.changed.notify.M2A', action: 'map', userId: 77, ...pair },
    { type: 'user.changed.notify.M2A', action: 'create', userId: 77, hwid_ms: pair.hwid_ms, hwid_kb: 0x3010 },
    { type: 'user.list.notify.M2A', users: [{ id: 77, devices: [{ hwid: pair.hwid_ms }] }, { id: 78, devices: [{ hwid: pair.hwid_kb }] }] },
    { type: 'user.list.notify.M2A', users: [{ id: 77, devices: [{ hwid: pair.hwid_ms, type: 'keyboard' }, { hwid: pair.hwid_kb, type: 'mouse' }] }] },
    { type: 'user.list.notify.M2A', users: [{ id: 77, devices: [{ hwid: pair.hwid_ms }, { hwid: 0x3010 }] }] },
  ]) {
    const f = fixture(); const seat = await f.client.begin(signal());
    await seat.move(-1, 0, signal()); await seat.button('left', true, signal());
    const before = f.socket.sent.length;
    f.socket.emit(message);
    await assert.rejects(seat.move(-2, 0, signal()));
    await assert.rejects(seat.button('left', false, signal()));
    await assert.rejects(seat.dispose(), /未确认/);
    assert.equal(f.socket.sent.length, before, JSON.stringify(message));
  }
});

test('same-pair create notifications coexist; missing virtual inventory does not revoke the seat', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'user.create.request.A2M') {
      socket.emit({ type: 'user.changed.notify.M2A', action: 'create', userId: 77, ...pair });
      socket.respond(message); return true;
    }
  });
  const seat = await f.client.begin(signal());
  f.socket.emit({ type: 'user.changed.notify.M2A', action: 'create', userId: 77, ...pair });
  f.socket.emit({ type: 'user.create.notify.M2A', ...pair });
  f.socket.emit({ type: 'user.list.notify.M2A', users: [] });
  f.socket.emit({ type: 'user.list.notify.M2A', users: [{ id: 77, devices: [{ hwid: pair.hwid_ms, type: 'mouse' }, { hwid: pair.hwid_kb, type: 'keyboard' }] }] });
  await seat.move(-1, 0, signal());
  const before = f.socket.sent.length;
  f.socket.emit({ type: 'user.list.notify.M2A', users: [{ id: 78, devices: [{ hwid: pair.hwid_ms }, { hwid: pair.hwid_kb }] }] });
  await assert.rejects(seat.move(-1, 0, signal()));
  await assert.rejects(seat.dispose());
  assert.equal(f.socket.sent.length, before);
});

test('disposal accepts its matching changed notification before the dedicated notification', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'user.dispose.request.A2M') {
      socket.emit({ type: 'user.changed.notify.M2A', action: 'dispose', userId: 77, ...pair });
      socket.respond(message); return true;
    }
  });
  const seat = await f.client.begin(signal()); await seat.dispose();
  assert.equal(seat.closed, true);
});

test('changed-only disposal plus ACK confirms cleanup, and later duplicate notices are harmless', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'user.dispose.request.A2M') {
      socket.emit({ type: 'user.changed.notify.M2A', action: 'dispose', userId: 77, ...pair });
      socket.emit({ type: message.type, ok: true }); return true;
    }
    if (message.type === 'client.logout.request.A2M') {
      socket.emit({ type: 'user.dispose.notify.M2A', ...pair });
      socket.emit({ type: 'user.changed.notify.M2A', action: 'dispose', userId: 77, ...pair });
      socket.emit({ type: message.type, ok: true }); return true;
    }
  });
  const seat = await f.client.begin(signal()); await seat.dispose();
  assert.equal(seat.closed, true);
});

test('mode change during a motion ACK cannot be undone to continue the same gesture', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'pointer.motion.request.A2M') {
      socket.emit({ type: 'server.mode.notify.M2A', mode: ['switched'] });
      socket.emit({ type: 'server.mode.notify.M2A', mode: ['multiplex'] });
      socket.emit({ type: message.type, ok: true }); return true;
    }
  });
  const seat = await f.client.begin(signal());
  await assert.rejects(seat.move(-1, 0, signal()), /改变/);
  await assert.rejects(seat.button('left', true, signal()), /改变/);
  await seat.dispose();
  assert.equal(inputs(f.socket).length, 1);
});

test('connection loss before create gives setup instructions without a false held-button warning', async () => {
  const f = fixture((message, socket) => {
    if (message.type === 'client.login.request.A2M') { socket.close(); return true; }
  });
  await assert.rejects(f.client.begin(signal()), (error: Error) => /127\.0\.0\.1:41001/.test(error.message)
    && /Multiplex/.test(error.message) && !/未确认|按键已释放/.test(error.message));
  assert.equal(inputs(f.socket).length, 0);
});

test('a rejected create never authorizes explicit disposal of the allocated pair', async () => {
  for (const notifyFirst of [false, true]) {
    const f = fixture((message, socket) => {
      if (message.type === 'user.create.request.A2M') {
        if (notifyFirst) socket.emit({ type: 'user.create.notify.M2A', ...pair });
        socket.emit({ type: message.type, ok: false }); return true;
      }
    });
    await assert.rejects(f.client.begin(signal()), /未确认虚拟指针已释放/);
    assert.equal(f.socket.sent.at(-1)?.type, 'user.create.request.A2M');
    assert.equal(f.socket.sent.some(message => message.type === 'user.dispose.request.A2M'), false);
    assert.equal(inputs(f.socket).length, 0);
    assert.equal(f.socket.closeCount, 1);
  }
});

test('external disposal during cleanup UP retires the pair before any explicit dispose', async () => {
  for (const notice of [
    { type: 'user.dispose.notify.M2A', ...pair },
    { type: 'user.changed.notify.M2A', action: 'dispose', userId: 77, ...pair },
  ]) {
    const f = fixture((message, socket) => {
      if (message.type === 'pointer.button.request.A2M' && message.button === 2) {
        socket.emit(notice);
        socket.emit({ type: message.type, ok: true }); return true;
      }
    });
    const seat = await f.client.begin(signal());
    await seat.move(-1, 0, signal()); await seat.button('left', true, signal());
    await assert.rejects(seat.dispose(), /协议|未确认/);
    assert.equal(f.socket.sent.at(-1)?.type, 'pointer.button.request.A2M');
    assert.equal(f.socket.sent.at(-1)?.button, 2);
    assert.equal(f.socket.sent.some(message => message.type === 'user.dispose.request.A2M'), false);
    assert.equal(f.socket.closeCount, 1);
    await assert.rejects(seat.button('left', false, signal()));
    assert.equal(inputs(f.socket).length, 3);
  }
});
