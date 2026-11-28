/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ComputerError } from './types.ts';
import { launchTouchBrowser, type TouchBrowser, type TouchViewport } from './browser-touch-pipe.ts';

export interface BrowserTouchSession { sessionId: string; width: number; height: number }
export interface BrowserTouchDrag { sessionId: string; x: number; y: number; toX: number; toY: number; durationMs?: number }
export interface BrowserTouchBackend {
  open(url: string, signal: AbortSignal): Promise<BrowserTouchSession>;
  status(signal: AbortSignal): Promise<BrowserTouchSession | null>;
  perform(op: BrowserTouchDrag, signal: AbortSignal): Promise<{status:'submitted';gesture:'drag';durationMs:number}>;
  close(expectedSessionId?: string): Promise<void>;
}

type Seat = { id: string; profile: string; browser: TouchBrowser; cleanup?: Promise<void> };
const changed = () => new ComputerError('browser_touch_session','协作窗口已关闭或被替换，请核对当前窗口。');
const cleanupFailed = () => new ComputerError('browser_touch_cleanup','未确认专用 Chrome 及其临时配置已释放，请重试关闭。');
function gameUrl(raw: string) {
  let url: URL;
  try {
    if (typeof raw !== 'string' || raw.length>4096 || /[\x00-\x20\x7f\\]/.test(raw)) throw Error();
    url = new URL(raw);
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password || !url.hostname) throw Error();
  } catch { throw new ComputerError('browser_touch_url','请输入完整的 HTTP 或 HTTPS 游戏网址。'); }
  return url.href;
}
function checkPoint(x: number,y: number,v: TouchViewport) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x<0 || y<0 || x>=v.width || y>=v.height)
    throw new ComputerError('browser_touch_bounds','起点和终点必须位于游戏可见视口内，坐标以 CSS 像素计。');
}
function visible(v: TouchViewport) {
  if (v.minimized) throw new ComputerError('browser_touch_minimized','请先恢复游戏窗口。');
}
export class BrowserTouchController implements BrowserTouchBackend {
  private root: string;
  private launch: typeof launchTouchBrowser;
  private seat?: Seat;
  constructor(options: {profileRoot: string}, launch: typeof launchTouchBrowser = launchTouchBrowser) {
    this.root = resolve(options.profileRoot); this.launch = launch;
  }
  private async removeProfile(profile: string) {
    try {
      const actualRoot = await realpath(this.root);
      if (resolve(actualRoot).toLowerCase()!==this.root.toLowerCase() || dirname(profile)!==this.root ||
        !/^session-[a-z0-9]{6}$/i.test(basename(profile)) ||
        resolve(await realpath(profile)).toLowerCase()!==profile.toLowerCase()) throw cleanupFailed();
      await rm(profile,{recursive:true,maxRetries:7,retryDelay:100});
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw cleanupFailed();
    }
  }
  private async retire(seat: Seat) {
    if (!seat.cleanup) {
      seat.cleanup = (async () => {
        await seat.browser.close();
        await this.removeProfile(seat.profile);
        if (this.seat===seat) this.seat = undefined;
      })().catch(error => { seat.cleanup=undefined; throw error; });
    }
    await seat.cleanup;
  }
  async open(raw: string, signal: AbortSignal): Promise<BrowserTouchSession> {
    signal.throwIfAborted();
    const url = gameUrl(raw);
    if (this.seat) {
      if (this.seat.cleanup) await this.seat.cleanup;
      else if (await this.status(signal)) throw new ComputerError('browser_touch_busy','已有协作窗口，请先在网页关闭它。');
    }
    await mkdir(this.root,{recursive:true});
    if (resolve(await realpath(this.root)).toLowerCase()!==this.root.toLowerCase()) throw cleanupFailed();
    const profile = await mkdtemp(join(this.root,'session-'));
    let seat: Seat | undefined;
    try {
      signal.throwIfAborted();
      seat = {id:randomUUID(),profile,browser:this.launch(profile,url)};
      this.seat = seat;
      const current = seat;
      // The user may close the window directly. Dispose this profile even without another task.
      void seat.browser.exited.then(()=>this.retire(current)).catch(()=>{ /* A later close retries and surfaces cleanup errors. */ });
      await seat.browser.attach(url,signal);
      const {width,height} = await seat.browser.viewport(signal);
      return {sessionId:seat.id,width,height};
    } catch (e) {
      if (seat) await this.retire(seat); else await this.removeProfile(profile);
      if (e instanceof ComputerError || signal.aborted) throw e;
      throw new ComputerError('browser_touch_unavailable','专用游戏窗口未能启动。');
    }
  }
  async status(signal: AbortSignal): Promise<BrowserTouchSession|null> {
    signal.throwIfAborted();
    const seat = this.seat;
    if (!seat) return null;
    if (seat.cleanup) { await seat.cleanup; return null; }
    try {
      const {width,height} = await seat.browser.viewport(signal);
      return {sessionId:seat.id,width,height};
    } catch (e) {
      if (signal.aborted || (e instanceof ComputerError && e.code==='browser_touch_viewport')) throw e;
      await this.retire(seat);
      return null;
    }
  }
  async perform(op: BrowserTouchDrag, signal: AbortSignal) {
    signal.throwIfAborted();
    const seat = this.seat;
    if (!seat || seat.cleanup || seat.id!==op.sessionId) throw changed();
    const durationMs = op.durationMs??450;
    if (!Number.isInteger(durationMs) || durationMs<100 || durationMs>5000 || (op.x===op.toX && op.y===op.toY))
      throw new ComputerError('browser_touch_gesture','拖动时长须为 100 至 5000 毫秒，且起点和终点须不同。');
    const start = await seat.browser.viewport(signal);
    visible(start);
    checkPoint(op.x,op.y,start); checkPoint(op.toX,op.toY,start);
    let held = false;
    try {
      held = true;
      await seat.browser.contact('touchStart',op.x,op.y,signal);
      const began = performance.now();
      let fraction = 0;
      while (fraction<1) {
        await delay(Math.min(20, Math.max(0,durationMs-(performance.now()-began))),undefined,{signal});
        const v = await seat.browser.viewport(signal);
        visible(v);
        if (v.width!==start.width || v.height!==start.height) throw changed();
        fraction = Math.min(1,(performance.now()-began)/durationMs);
        await seat.browser.contact('touchMove',op.x+(op.toX-op.x)*fraction,op.y+(op.toY-op.y)*fraction,signal);
      }
      await seat.browser.contact('touchEnd',0,0,signal);
      held = false;
      return {status:'submitted' as const,gesture:'drag' as const,durationMs};
    } catch {
      if (held) {
        try { await seat.browser.contact('touchCancel',0,0,AbortSignal.timeout(600)); }
        catch { await this.retire(seat); }
      }
      throw new ComputerError('browser_touch_interrupted','协作触点中断，动作可能已部分提交，请核对棋盘后再操作。');
    }
  }
  async close(expectedSessionId?: string) {
    const seat = this.seat;
    if (expectedSessionId!==undefined && (!seat || expectedSessionId!==seat.id)) throw changed();
    if (seat) await this.retire(seat);
  }
}
