/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { ComputerError, type MouseOperation } from './types.ts';

export type MouseButton = 'left' | 'right' | 'middle';

/** The backend owns this virtual pointer. Its methods must never address the system mouse. */
export interface MouseSeat {
  readonly closed: boolean;
  validatePoint(x: number, y: number): void;
  move(x: number, y: number, signal: AbortSignal): Promise<void>;
  button(button: MouseButton, down: boolean, signal: AbortSignal): Promise<void>;
  wheel(delta: number, signal: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}
export interface MouseBackend { begin(signal: AbortSignal): Promise<MouseSeat> }

async function drag(seat: MouseSeat, op: Extract<MouseOperation, {gesture: 'drag'}>, signal: AbortSignal) {
  const duration = op.durationMs ?? 300;
  const start = performance.now();
  let fraction = 0;
  while (fraction < 1) {
    // Use elapsed time so a slow backend skips intermediate points instead of queuing stale motion.
    await delay(Math.min(20, Math.max(0, duration - (performance.now() - start))), undefined, { signal });
    fraction = Math.min(1, (performance.now() - start) / duration);
    await seat.move(Math.round(op.x + (op.toX - op.x) * fraction),
      Math.round(op.y + (op.toY - op.y) * fraction), signal);
  }
}

/** Called on the engine's serialized task queue, including disposal. */
export class IndependentMouse {
  private seat?: MouseSeat;
  private backend: MouseBackend;
  constructor(backend: MouseBackend) { this.backend = backend; }

  async close() {
    const seat = this.seat;
    this.seat = undefined;
    if (seat) await seat.dispose();
  }

  async perform(op: MouseOperation, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.seat?.closed) {
      this.seat = undefined;
      throw new ComputerError('mouse_disconnected', '上次使用的虚拟指针已断开。本次手势尚未提交，请先在 MouseMux 中核对指针状态。');
    }
    this.seat ??= await this.backend.begin(signal);
    const seat = this.seat;
    let held: MouseButton | undefined;
    let started = false;
    try {
      signal.throwIfAborted();
      seat.validatePoint(op.x, op.y);
      if (op.gesture === 'drag') seat.validatePoint(op.toX, op.toY);
      started = true;
      await seat.move(op.x, op.y, signal);
      if (op.gesture === 'scroll') await seat.wheel(op.delta, signal);
      if (op.gesture === 'click' || op.gesture === 'drag') {
        signal.throwIfAborted();
        // Track it before sending: delivery can succeed even if the reply is lost.
        held = op.button ?? 'left';
        await seat.button(held, true, signal);
        if (op.gesture === 'drag') await drag(seat, op, signal);
        await seat.button(held, false, signal);
        held = undefined;
      }
      return { status: 'submitted' as const, gesture: op.gesture };
    } catch (error) {
      let releaseUnknown = false;
      if (held) {
        // The caller's signal may already be cancelled; only release this seat's button.
        try { await seat.button(held, false, AbortSignal.timeout(500)); }
        catch { releaseUnknown = true; }
      }
      let disposalUnknown = false;
      try { await this.close(); } catch { disposalUnknown = true; }
      const details = error instanceof ComputerError ? error.message + ' ' : '';
      throw new ComputerError('mouse_interrupted', details + (started ? '独立鼠标动作中断，输入可能已部分提交。请核对后再操作，不要自动重试。' : '本次手势尚未提交。')
        + (releaseUnknown ? '未确认按键已松开。' : '') + (disposalUnknown ? '未确认虚拟指针已释放。' : ''));
    }
  }
}
