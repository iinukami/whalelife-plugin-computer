/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { ComputerError } from './types.ts';
import type { MouseButton, MouseSeat } from './mouse.ts';

export type MouseMuxSocket = Pick<WebSocket, 'readyState' | 'send' | 'close' | 'addEventListener' | 'removeEventListener'>;
interface Options {
  /** Dependency injection for isolated tests; never read from tool arguments or settings. */
  socketFactory?: (url: string) => MouseMuxSocket;
  timeoutMs?: number;
}
type Message = Record<string, unknown> & { type: string };
type Pair = { hwid_ms: number; hwid_kb: number };
type Rect = { x: number; y: number; w: number; h: number };
type Pending = {
  type: string;
  accept?: (message: Message) => boolean;
  ack?: Message;
  notified: boolean;
  finish(error?: Error): void;
};
const endpoint = 'ws://127.0.0.1:41001';
const setupMessage = '请检查本机 MouseMux V3 Web SDK 服务（127.0.0.1:41001）是否已启动，并启用 Multiplex 模式。';
const unavailable = () => new ComputerError('mouse_unavailable', 'MouseMux 连接不可用；未确认虚拟指针和按键已释放，请在 MouseMux 中核对。');
const invalid = () => new ComputerError('mouse_protocol', 'MouseMux 返回了无法确认的协议状态，已停止该连接；请核对虚拟指针，不要自动重试。');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const int32 = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= -2147483648 && (value as number) <= 2147483647;
const virtualID = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0x3000 && (value as number) <= 0x33ff;
function rectangles(value: unknown): Rect[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) throw invalid();
  return value.map(row => {
    if (!object(row) || !int32(row.x) || !int32(row.y) || !int32(row.w) || !int32(row.h)
      || row.w < 1 || row.h < 1 || !int32(row.x + row.w - 1) || !int32(row.y + row.h - 1)) throw invalid();
    return { x: row.x, y: row.y, w: row.w, h: row.h };
  });
}

/**
 * MouseMux V3 wire protocol, independently implemented from the official SDK Test
 * 3.0.19 sources: core/{connection,messages,validation}.js, state/users.js and
 * input/virtual.js. https://www.mousemux.com/pages/sdk-web/
 * ACKs echo the request type; there is no request ID. One request is in flight,
 * and timeout/cancellation permanently retires that socket. Notifications from
 * other users are never authority to address their devices. The local MouseMux
 * server remains trusted; this is not an isolation boundary against other apps.
 */
export class MouseMuxClient {
  private factory: (url: string) => MouseMuxSocket;
  private timeout: number;
  private injected: boolean;
  constructor(options: Options = {}) {
    this.injected = options.socketFactory !== undefined;
    this.factory = options.socketFactory ?? (url => new WebSocket(url));
    this.timeout = options.timeoutMs ?? 2500;
    if (!Number.isInteger(this.timeout) || this.timeout < 1 || this.timeout > 10000) throw new Error('Invalid MouseMux timeout');
  }
  async begin(signal: AbortSignal): Promise<MouseSeat> {
    signal.throwIfAborted();
    if (process.platform !== 'win32' && !this.injected) throw new ComputerError('mouse_unavailable', '独立鼠标仅支持 Windows。');
    let socket: MouseMuxSocket;
    try { socket = this.factory(endpoint); } catch { throw new ComputerError('mouse_unavailable', setupMessage); }
    const seat = new Seat(socket, this.timeout);
    try { await seat.start(signal); return seat; }
    catch (error) {
      let uncertain = false;
      try { await seat.dispose(); } catch { uncertain = true; }
      if (!seat.mayOwnPointer) throw new ComputerError('mouse_unavailable',
        (error instanceof ComputerError && error.code !== 'mouse_unavailable' ? error.message + ' ' : '') + setupMessage);
      const message = error instanceof ComputerError ? error.message : 'MouseMux 初始化中断。';
      throw new ComputerError('mouse_unavailable', message + (uncertain ? '未确认虚拟指针已释放，请在 MouseMux 中核对。' : ''));
    }
  }
}

class Seat implements MouseSeat {
  private socket: MouseMuxSocket;
  private timeout: number;
  private pending?: Pending;
  private openWait?: (error?: Error) => void;
  private ended = false;
  private closing = false;
  private clean = false;
  private allocated?: Pair;
  private ownerId?: number;
  private creating = false;
  private created = false;
  private disposed = false;
  private multiplex = false;
  private routeInvalid = false;
  private screens: Rect[] = [];
  private position?: { x: number; y: number };
  private held = new Set<MouseButton>();
  private knownIDs = new Set<number>();
  private queue: Promise<unknown> = Promise.resolve();
  private disposal?: Promise<void>;
  constructor(socket: MouseMuxSocket, timeout: number) {
    this.socket = socket;
    this.timeout = timeout;
    socket.addEventListener('open', this.onOpen);
    socket.addEventListener('message', this.onMessage);
    socket.addEventListener('error', this.onError);
    socket.addEventListener('close', this.onError);
  }
  get closed() { return this.ended || this.closing || this.disposed; }
  get mayOwnPointer() { return this.creating; }
  private onOpen = () => { this.openWait?.(); };
  private onError = () => { this.fail(unavailable()); };
  private onMessage = (event: Event) => {
    if (this.ended) return;
    try {
      const raw: unknown = (event as MessageEvent).data;
      if (typeof raw !== 'string' || raw.length > 262144) throw invalid();
      const data: unknown = JSON.parse(raw);
      if (!object(data) || typeof data.type !== 'string') throw invalid();
      const message = data as Message;
      if (message.type === 'server.ping.notify.M2A') {
        // Keepalive is the only untracked request; its ACK cannot match an input.
        this.socket.send(JSON.stringify({ type: 'client.pong.request.A2M' }));
        return;
      }
      if (message.type === 'server.shutdown.notify.M2A' || message.type === 'server.timeout.stopped.notify.M2A') throw unavailable();
      if (message.type === 'server.mode.notify.M2A') {
        this.multiplex = Array.isArray(message.mode) && message.mode.includes('multiplex')
          && !message.mode.includes('switched') && !message.mode.includes('native');
        if (this.creating && !this.multiplex) this.routeInvalid = true;
      }
      if (message.type === 'screen.list.notify.M2A') {
        const screens = rectangles(message.screens);
        if (this.creating && JSON.stringify(screens) !== JSON.stringify(this.screens)) this.routeInvalid = true;
        this.screens = screens;
      }
      // A topology change invalidates the cached coordinates. Reconnect explicitly
      // after checking the new desktop; do not continue a partially sent drag.
      if (message.type === 'screen.change.notify.M2A') { this.screens = []; if (this.creating) this.routeInvalid = true; }
      if (message.type === 'user.list.notify.M2A') {
        if (!Array.isArray(message.users) || message.users.length > 4096) throw invalid();
        this.knownIDs.clear();
        for (const user of message.users) {
          if (!object(user)) throw invalid();
          for (const id of [user.hwid_ms, user.hwid_kb]) if (Number.isInteger(id)) this.knownIDs.add(id as number);
          if (user.devices !== undefined && !Array.isArray(user.devices)) throw invalid();
          for (const device of (user.devices ?? []) as unknown[]) {
            if (!object(device) || !Number.isInteger(device.hwid)) throw invalid();
            this.knownIDs.add(device.hwid as number);
          }
        }
        if (this.created && this.allocated && !this.disposed) {
          const pair = this.allocated;
          const owners = message.users.filter(user => object(user) && Array.isArray(user.devices)
            && user.devices.some(device => object(device) && (device.hwid === pair.hwid_ms || device.hwid === pair.hwid_kb)));
          // The SDK preserves virtual users missing from ordinary list refreshes.
          // Only positive evidence of a conflicting binding retires authority.
          if (owners.length > 1) throw invalid();
          if (owners.length === 1) {
            const owner = owners[0] as Record<string, unknown>;
            const devices = owner.devices as Record<string, unknown>[];
            if (devices.some(device => device.hwid !== pair.hwid_ms && device.hwid !== pair.hwid_kb)
              || devices.some(device => (device.hwid === pair.hwid_ms && device.type === 'keyboard')
                || (device.hwid === pair.hwid_kb && device.type === 'mouse'))
              || (owner.hwid_ms !== undefined && owner.hwid_ms !== pair.hwid_ms)
              || (owner.hwid_kb !== undefined && owner.hwid_kb !== pair.hwid_kb)
              || (this.ownerId !== undefined && owner.id !== this.ownerId)) throw invalid();
            if (devices.some(device => device.hwid === pair.hwid_ms) && devices.some(device => device.hwid === pair.hwid_kb)
              && Number.isInteger(owner.id)) this.ownerId = owner.id as number;
          }
        }
      }
      if (message.type === 'user.create.notify.M2A') {
        for (const id of [message.hwid_ms, message.hwid_kb]) if (Number.isInteger(id)) this.knownIDs.add(id as number);
      }
      const pair = this.allocated;
      if (pair && message.type === 'user.changed.notify.M2A') {
        const touches = message.hwid_ms === pair.hwid_ms || message.hwid_ms === pair.hwid_kb
          || message.hwid_kb === pair.hwid_ms || message.hwid_kb === pair.hwid_kb
          || (this.ownerId !== undefined && message.userId === this.ownerId);
        if (touches) {
          if (message.hwid_ms !== pair.hwid_ms || message.hwid_kb !== pair.hwid_kb) throw invalid();
          if (message.action === 'create') {
            if (this.ownerId !== undefined && message.userId !== this.ownerId) throw invalid();
            if (Number.isInteger(message.userId)) this.ownerId = message.userId as number;
          } else if (message.action === 'dispose' && this.closing
            && (this.disposed || this.pending?.type === 'user.dispose.request.A2M')) {
            this.disposed = true;
            this.held.clear();
          } else {
            // A remap or external disposal invalidates authority, including the
            // authority to send UP/dispose to an ID which may now be reassigned.
            throw invalid();
          }
        }
      }
      if (pair && (message.type === 'user.create.notify.M2A' || message.type === 'user.dispose.notify.M2A')) {
        const touches = message.hwid_ms === pair.hwid_ms || message.hwid_ms === pair.hwid_kb
          || message.hwid_kb === pair.hwid_ms || message.hwid_kb === pair.hwid_kb;
        if (touches && (message.hwid_ms !== pair.hwid_ms || message.hwid_kb !== pair.hwid_kb)) throw invalid();
        if (touches && message.type === 'user.dispose.notify.M2A') {
          if (!this.closing || (!this.disposed && this.pending?.type !== 'user.dispose.request.A2M')) throw invalid();
          this.disposed = true;
          this.held.clear();
        }
      }
      if (message.type.endsWith('.A2M') && Object.hasOwn(message, 'ok')) {
        if (message.type === 'client.pong.request.A2M') return;
        const pending = this.pending;
        // No request IDs means an unexpected/duplicate ACK invalidates ordering.
        if (!pending || message.type !== pending.type || pending.ack || typeof message.ok !== 'boolean') throw invalid();
        if (!message.ok) {
          pending.finish(new ComputerError('mouse_rejected', 'MouseMux 拒绝了该请求；动作可能未完成，请核对后再操作。'));
          return;
        }
        if (pair && message.hwid !== undefined && message.hwid !== pair.hwid_ms) throw invalid();
        pending.ack = message;
        if (pending.notified) pending.finish();
        return;
      }
      const pending = this.pending;
      if (pending?.accept?.(message)) {
        pending.notified = true;
        if (pending.ack) pending.finish();
      }
    } catch (error) { this.fail(error instanceof ComputerError ? error : invalid()); }
  };
  private fail(error: Error) {
    if (this.ended) return;
    this.ended = true;
    this.openWait?.(error);
    this.pending?.finish(error);
    this.detach();
    try { this.socket.close(); } catch { /* No release is claimed after transport loss. */ }
  }
  private detach() {
    this.socket.removeEventListener('open', this.onOpen);
    this.socket.removeEventListener('message', this.onMessage);
    this.socket.removeEventListener('error', this.onError);
    this.socket.removeEventListener('close', this.onError);
  }
  private async open(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.socket.readyState === 1) return;
    if (this.ended || this.socket.readyState > 1) throw unavailable();
    await new Promise<void>((resolve, reject) => {
      const abort = () => this.fail(unavailable());
      const timer = setTimeout(abort, this.timeout);
      this.openWait = error => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.openWait = undefined;
        if (error) reject(error); else resolve();
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  private async request(type: string, fields: Record<string, unknown>, signal: AbortSignal,
    accept?: (message: Message) => boolean): Promise<Message> {
    signal.throwIfAborted();
    if (this.ended || this.socket.readyState !== 1) throw unavailable();
    if (this.pending) throw invalid();
    return new Promise<Message>((resolve, reject) => {
      const abort = () => this.fail(new ComputerError('mouse_uncertain', 'MouseMux 回执超时或操作已取消，提交结果不确定；不要自动重试。'));
      const timer = setTimeout(abort, this.timeout);
      const pending: Pending = {
        type, accept, notified: !accept,
        finish: error => {
          if (this.pending !== pending) return;
          this.pending = undefined;
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          if (error) reject(error); else resolve(pending.ack!);
        },
      };
      this.pending = pending;
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) { abort(); return; }
      try {
        if (type === 'user.create.request.A2M') this.creating = true;
        this.socket.send(JSON.stringify({ type, ...fields }));
      }
      catch { this.fail(unavailable()); }
    });
  }
  async start(signal: AbortSignal) {
    await this.open(signal);
    await this.request('client.login.request.A2M', { appName: 'WhaleLife Computer', appVersion: '0.2.0' }, signal);
    await this.request('server.info.request.A2M', {}, signal, data => {
      if (data.type !== 'server.info.notify.M2A') return false;
      if (typeof data.version !== 'string' || !/^3\./.test(data.version)
        || typeof data.protocol_version !== 'string' || !data.protocol_version || data.protocol_version.length > 100) throw invalid();
      return true;
    });
    await this.request('server.mode.request.A2M', {}, signal, data => data.type === 'server.mode.notify.M2A');
    if (!this.multiplex) throw new ComputerError('mouse_mode', '请先在 MouseMux 中启用 Multiplex 模式。');
    await this.request('screen.list.request.A2M', {}, signal, data => data.type === 'screen.list.notify.M2A');
    await this.request('user.list.request.A2M', {}, signal, data => data.type === 'user.list.notify.M2A');
    const allocated = await this.request('user.hwid.request.A2M', {}, signal);
    if (!virtualID(allocated.hwid_ms) || !virtualID(allocated.hwid_kb) || allocated.hwid_ms === allocated.hwid_kb
      || this.knownIDs.has(allocated.hwid_ms) || this.knownIDs.has(allocated.hwid_kb)) throw invalid();
    this.allocated = { hwid_ms: allocated.hwid_ms, hwid_kb: allocated.hwid_kb };
    await this.request('user.create.request.A2M', this.allocated, signal,
      data => data.type === 'user.create.notify.M2A' && data.hwid_ms === this.allocated!.hwid_ms && data.hwid_kb === this.allocated!.hwid_kb);
    this.created = true;
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }
  private ready() {
    if (this.closed || !this.created || !this.allocated) throw unavailable();
    if (this.routeInvalid || !this.multiplex || this.screens.length === 0) throw new ComputerError('mouse_changed', 'MouseMux 模式或屏幕布局已改变；已停止该动作，请核对后重新操作。');
    return this.allocated.hwid_ms;
  }
  validatePoint(x: number, y: number): void {
    this.ready();
    if (!int32(x) || !int32(y) || !this.screens.some(s => x >= s.x && y >= s.y && x < s.x + s.w && y < s.y + s.h))
      throw new ComputerError('mouse_bounds', '鼠标坐标不在 MouseMux 报告的屏幕范围内。');
  }
  move(x: number, y: number, signal: AbortSignal): Promise<void> {
    return this.serial(async () => {
      const hwid = this.ready();
      this.validatePoint(x, y);
      await this.request('pointer.motion.request.A2M', { hwid, x, y }, signal);
      this.ready();
      this.position = { x, y };
    });
  }
  button(button: MouseButton, down: boolean, signal: AbortSignal): Promise<void> {
    return this.serial(async () => {
      // UP remains available after a mode/topology change, only on our own seat.
      const hwid = down ? this.ready() : this.allocated?.hwid_ms;
      if (!hwid || this.disposed || this.ended || this.closing) throw unavailable();
      const flag = { left: 1, right: 4, middle: 16 }[button];
      if (typeof flag !== 'number' || typeof down !== 'boolean' || (down && !this.position)) throw invalid();
      if (down) this.held.add(button);
      await this.request('pointer.button.request.A2M', { hwid, button: down ? flag : flag * 2 }, signal);
      if (down) this.ready();
      if (!down) this.held.delete(button);
    });
  }
  wheel(delta: number, signal: AbortSignal): Promise<void> {
    return this.serial(async () => {
      const hwid = this.ready();
      if (!Number.isInteger(delta) || delta < -32768 || delta > 32767 || !this.position) throw invalid();
      await this.request('pointer.wheel.request.A2M', { hwid, delta, horizontal: false }, signal);
      this.ready();
    });
  }
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.closing = true;
    this.disposal = this.serial(async () => {
      if (this.clean) return;
      if (this.ended) { if (this.creating) throw unavailable(); this.clean = true; return; }
      try {
        // Allocation and an attempted create are not proof that this client
        // owns a registered user. A rejected or unconfirmed create must never
        // authorize explicit device disposal; close only this socket instead.
        if (this.creating && !this.created) throw unavailable();
        const signal = new AbortController().signal;
        if (this.allocated && this.created && !this.disposed) {
          for (const button of this.held) {
            await this.request('pointer.button.request.A2M', { hwid: this.allocated.hwid_ms,
              button: { left: 2, right: 8, middle: 32 }[button] }, signal);
          }
          this.held.clear();
          await this.request('user.dispose.request.A2M', this.allocated, signal,
            data => (data.type === 'user.dispose.notify.M2A' || (data.type === 'user.changed.notify.M2A' && data.action === 'dispose'))
              && data.hwid_ms === this.allocated!.hwid_ms && data.hwid_kb === this.allocated!.hwid_kb);
        }
        await this.request('client.logout.request.A2M', { appName: 'WhaleLife Computer', reason: 'release' }, signal);
        this.clean = true;
      } finally {
        this.fail(unavailable());
      }
    });
    return this.disposal;
  }
}
