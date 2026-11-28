/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { MouseBackend, MouseButton, MouseSeat } from './mouse.ts';
import { ComputerError } from './types.ts';

type Helper = ChildProcessByStdio<Writable, Readable, null>;
type Frame = Record<string, unknown>;
type Screen = { x: number; y: number; w: number; h: number };
type Pending = { id: number; resolve(frame: Frame): void; reject(error: Error): void };
const unavailable = () => new ComputerError('mouse_unavailable', '无法启动本机指针代理，请核对发行文件及当前交互桌面。');
const uncertain = () => new ComputerError('mouse_uncertain', '本机指针代理连接中断或回执不匹配，提交结果不确定。');
const pointError = () => new ComputerError('mouse_bounds', '坐标超出当前显示器范围。');
const cleanupError = () => new ComputerError('mouse_cleanup', '未确认独立指针和按键已释放。');
const record = (value: unknown): value is Frame => typeof value === 'object' && value !== null && !Array.isArray(value);
// Only fixed diagnostics may enter the tool result. Never expose arbitrary pipe output.
const publicReasons = new Set([
  '当前未处于可用的普通 Windows 输入桌面。', '当前桌面或窗口不支持独立鼠标输入。',
  '请从普通用户权限启动鲸鲸以控制桌面鼠标。', '指针所在位置没有可操作的可见窗口客户区。',
  '目标窗口、位置或桌面已经改变，请重新核对位置。', '拖动离开原控件或目标被遮挡，已停止。',
  '显示器布局已改变，请重新核对桌面坐标。', '目标窗口拒绝了独立鼠标消息。', '鼠标坐标不在可用显示器内。',
]);
function knownReason(frame: Frame): string {
  return typeof frame.error === 'string' && publicReasons.has(frame.error) ? frame.error : '';
}

function screenList(raw: unknown): Screen[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 128) throw unavailable();
  return raw.map(value => {
    if (!record(value)) throw unavailable();
    const { x, y, w, h } = value;
    if (typeof x !== 'number' || typeof y !== 'number' || typeof w !== 'number' || typeof h !== 'number' ||
        ![x, y, w, h, x+w, y+h].every(Number.isSafeInteger) || w <= 0 || h <= 0) throw unavailable();
    return { x, y, w, h };
  });
}

function spawnHelper(): Helper {
  if (process.platform !== 'win32') throw unavailable();
  return spawn(fileURLToPath(new URL('../native/DesktopPointer.exe', import.meta.url)), [], {
    shell: false, windowsHide: true, stdio: ['pipe','pipe','ignore'],
  });
}

/** The launcher is internal dependency injection for tests; it is never exposed in tool arguments or settings. */
export class DesktopPointerClient implements MouseBackend {
  private launch: () => Helper;
  private replyMs: number;
  constructor(launch: () => Helper = spawnHelper, replyMs = 1800) {
    this.launch = launch;
    this.replyMs = replyMs;
  }
  async begin(signal: AbortSignal): Promise<MouseSeat> {
    signal.throwIfAborted();
    let helper: Helper;
    try { helper = this.launch(); } catch { throw unavailable(); }
    const seat = new DesktopSeat(helper, this.replyMs);
    await seat.start(signal);
    return seat;
  }
}

class DesktopSeat implements MouseSeat {
  private child: Helper;
  private replyMs: number;
  private screens: Screen[] = [];
  private input = '';
  private sequence = 0;
  private pending?: Pending;
  private fault?: Error;
  private closing = false;
  private exited: Promise<number | null>;
  private shutdown?: Promise<number | null>;
  private disposal?: Promise<void>;

  constructor(child: Helper, replyMs: number) {
    this.child = child;
    this.replyMs = replyMs;
    this.exited = new Promise(resolve => child.once('close', code => {
      resolve(code);
      if (this.pending || !this.closing) this.retire(this.failure());
    }));
    child.on('error', () => this.retire(this.failure()));
    child.stdin.on('error', () => this.retire(this.failure()));
    child.stdout.on('error', () => this.retire(this.failure()));
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.receive(chunk));
    child.stdout.once('end', () => { if (this.pending || !this.closing) this.retire(this.failure()); });
  }
  get closed(): boolean { return this.closing || this.fault !== undefined; }
  private failure(): Error { return this.screens.length ? uncertain() : unavailable(); }

  private retire(error: Error): void {
    if (this.fault) return;
    this.fault = error;
    this.pending?.reject(error);
    // EOF lets the helper release its own held button and overlay after lost ACKs.
    // The handle is retired first so no later gesture can be sent through it.
    void this.stop().catch(() => {});
  }
  private stop(): Promise<number | null> {
    if (this.shutdown) return this.shutdown;
    this.shutdown = new Promise((resolve,reject) => {
      const force = setTimeout(() => {
        try { this.child.kill(); } catch { /* Still require an observed process close. */ }
      }, 750);
      const expiry = setTimeout(() => reject(cleanupError()), 1800);
      this.exited.then(code => { clearTimeout(force); clearTimeout(expiry); resolve(code); });
      try { this.child.stdin.end(); } catch { /* The child may already have closed the pipe. */ }
    });
    return this.shutdown;
  }

  private receive(chunk: string): void {
    if (this.fault) return;
    this.input += chunk;
    let newline: number;
    while ((newline = this.input.indexOf('\n')) >= 0) {
      if (newline > 16384) { this.retire(this.failure()); return; }
      const line = this.input.slice(0,newline).trim();
      this.input = this.input.slice(newline+1);
      let frame: unknown;
      try { frame = JSON.parse(line); } catch { this.retire(this.failure()); return; }
      const pending = this.pending;
      if (!record(frame) || !pending || (pending.id === 0
        ? typeof frame.ready !== 'boolean' : frame.id !== pending.id || typeof frame.ok !== 'boolean')) {
        this.retire(this.failure()); return;
      }
      pending.resolve(frame);
    }
    if (this.input.length > 16384) this.retire(this.failure());
  }

  private exchange(id: number, fields: Frame | undefined, signal: AbortSignal, ms: number): Promise<Frame> {
    if (this.fault) return Promise.reject(this.fault);
    if (this.pending) return Promise.reject(new ComputerError('mouse_busy','独立指针仍在执行上一条指令。'));
    signal.throwIfAborted();
    return new Promise((resolve,reject) => {
      const interrupt = () => this.retire(this.failure());
      const timer = setTimeout(interrupt,ms);
      const finish = () => {
        clearTimeout(timer); signal.removeEventListener('abort',interrupt); this.pending = undefined;
      };
      this.pending = { id, resolve: value => { finish(); resolve(value); }, reject: error => { finish(); reject(error); } };
      signal.addEventListener('abort',interrupt,{once:true});
      if (fields) {
        try { this.child.stdin.write(JSON.stringify({id,...fields})+'\n','utf8', error => { if (error) interrupt(); }); }
        catch { interrupt(); }
      }
    });
  }
  async start(signal: AbortSignal): Promise<void> {
    try {
      const frame = await this.exchange(0,undefined,signal,5000);
      if (!frame.ready) throw new ComputerError('mouse_unavailable',unavailable().message+knownReason(frame));
      if (this.fault) throw unavailable();
      this.screens = screenList(frame.screens);
    } catch (error) {
      this.retire(unavailable());
      await this.stop();
      throw error instanceof ComputerError ? error : unavailable();
    }
  }
  validatePoint(x: number, y: number): void {
    if (this.closed) throw this.failure();
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) ||
        !this.screens.some(s => x >= s.x && y >= s.y && x < s.x+s.w && y < s.y+s.h)) throw pointError();
  }
  private async command(fields: Frame, signal: AbortSignal): Promise<void> {
    if (this.closing || this.fault) throw this.fault ?? uncertain();
    const frame = await this.exchange(++this.sequence,fields,signal,this.replyMs);
    if (this.fault) throw this.fault;
    if (!frame.ok) {
      const error = new ComputerError('mouse_rejected','本机指针代理拒绝了此动作。'+
        (knownReason(frame) || '请核对目标窗口是否可见并能接收普通鼠标操作。'));
      this.retire(error);
      throw error;
    }
  }
  async move(x: number, y: number, signal: AbortSignal): Promise<void> {
    this.validatePoint(x,y);
    await this.command({op:'move',x,y},signal);
  }
  async button(button: MouseButton, down: boolean, signal: AbortSignal): Promise<void> {
    if (!['left','right','middle'].includes(button) || typeof down !== 'boolean') throw new ComputerError('mouse_input','鼠标按钮无效。');
    await this.command({op:'button',button,down},signal);
  }
  async wheel(delta: number, signal: AbortSignal): Promise<void> {
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1200) throw new ComputerError('mouse_input','滚轮量无效。');
    await this.command({op:'wheel',delta},signal);
  }

  dispose(): Promise<void> {
    if (!this.disposal) {
      this.closing = true;
      if (this.pending) this.retire(uncertain());
      this.disposal = this.close();
    }
    return this.disposal;
  }
  private async close(): Promise<void> {
    try {
      if (this.fault || this.pending) throw cleanupError();
      const frame = await this.exchange(++this.sequence,{op:'close'},new AbortController().signal,this.replyMs);
      if (this.fault || !frame.ok) throw cleanupError();
    } finally {
      const code = await this.stop();
      if (code !== 0) throw cleanupError();
    }
  }
}
