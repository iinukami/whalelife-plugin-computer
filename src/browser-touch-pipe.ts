/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ComputerError } from './types.ts';

export interface TouchViewport { width: number; height: number; minimized: boolean }
export interface TouchBrowser {
  readonly exited: Promise<void>;
  attach(url: string, signal: AbortSignal): Promise<void>;
  viewport(signal: AbortSignal): Promise<TouchViewport>;
  contact(type: 'touchStart'|'touchMove'|'touchEnd'|'touchCancel', x: number, y: number, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
type Json = Record<string, unknown>;
const obj = (v: unknown): Json => v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {};
const invalid = () => new ComputerError('browser_touch_changed','协作窗口或页面已改变，请在网页中重新打开游戏。');
const offline = () => new ComputerError('browser_touch_unavailable','无法连接专用 Chrome 窗口，请检查已安装 Chrome 且使用 Windows 交互桌面。');
// CDP separates a frame's document URL and its fragment. TargetInfo retains the full URL.
function sameFrameUrl(frame: Json, url: string) {
  if (typeof frame.url !== 'string') return false;
  return frame.url + (typeof frame.urlFragment === 'string' && !frame.url.includes('#') ? frame.urlFragment : '') === url;
}

type Method = 'Target.getTargets'|'Target.attachToTarget'|'Page.getFrameTree'|'Page.enable'|
  'Page.getLayoutMetrics'|'Browser.getWindowForTarget'|'Input.dispatchTouchEvent'|'Browser.close';
type Pending = {resolve(data: Json): void; reject(error: Error): void};

class PipeBrowser implements TouchBrowser {
  readonly exited: Promise<void>;
  private child: ChildProcess;
  private input: Writable;
  private pending = new Map<number, Pending>();
  private nextId = 0;
  private partial = Buffer.alloc(0);
  private failed = false;
  private invalidated = false;
  private url = '';
  private target = '';
  private session = '';
  private frame = '';
  private loader = '';
  private closing?: Promise<void>;
  constructor(child: ChildProcess) {
    this.child = child;
    this.input = child.stdio[3] as Writable;
    const output = child.stdio[4] as Readable;
    const disconnect = () => {
      this.failed = true;
      for (const item of this.pending.values()) item.reject(offline());
    };
    this.exited = new Promise(resolve => {
      child.once('close', () => { disconnect(); resolve(); });
    });
    child.on('error',disconnect);
    this.input.on('error',disconnect);
    output.on('error',disconnect);
    output.on('end',disconnect);
    output.on('data',(buf: Buffer) => {
      try { this.receive(buf); } catch { disconnect(); }
    });
  }
  private receive(buf: Buffer) {
    if (this.failed) return;
    const data = this.partial.length ? Buffer.concat([this.partial,buf]) : buf;
    let start = 0, end;
    while ((end = data.indexOf(0,start)) >= 0) {
      if (end-start > 2_000_000) throw offline();
      const row = obj(JSON.parse(data.toString('utf8',start,end)));
      start = end+1;
      if (typeof row.id === 'number') {
        const item = this.pending.get(row.id);
        if (row.error) item?.reject(offline()); else item?.resolve(obj(row.result));
      } else if (this.frame && row.sessionId === this.session) {
        const params = obj(row.params), frame = obj(params.frame);
        if (row.method === 'Inspector.detached' ||
          ((row.method === 'Page.frameStartedLoading' || row.method === 'Page.navigatedWithinDocument' ||
            row.method === 'Page.frameDetached') && params.frameId === this.frame) ||
          (row.method === 'Page.frameNavigated' && !frame.parentId &&
            (frame.id !== this.frame || frame.loaderId !== this.loader || !sameFrameUrl(frame,this.url)))) this.invalidated = true;
      } else if (this.session && row.method === 'Target.detachedFromTarget' && obj(row.params).sessionId === this.session) {
        this.invalidated = true;
      }
    }
    if (data.length-start > 2_000_000) throw offline();
    this.partial = Buffer.from(data.subarray(start));
  }
  private async call(method: Method, params: Json, signal: AbortSignal, page = false): Promise<Json> {
    signal.throwIfAborted();
    if (this.failed || this.child.exitCode !== null || this.child.signalCode !== null) throw offline();
    const id = ++this.nextId;
    return new Promise((resolve,reject) => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort',abort); this.pending.delete(id); };
      const abort = () => { finish(); reject(offline()); };
      const timer = setTimeout(abort,2200);
      signal.addEventListener('abort',abort,{once:true});
      this.pending.set(id,{resolve: value => { finish(); resolve(value); }, reject: err => { finish(); reject(err); }});
      try {
        this.input.write(JSON.stringify({id,method,params,...(page ? {sessionId:this.session} : {})})+'\0',err=>{if (err) abort();});
      } catch { abort(); }
    });
  }
  private async pages(signal: AbortSignal) {
    const result = await this.call('Target.getTargets',{},signal);
    if (!Array.isArray(result.targetInfos)) throw invalid();
    return result.targetInfos.map(obj).filter(t=>t.type==='page');
  }
  async attach(url: string, signal: AbortSignal) {
    this.url = url;
    const deadline = Date.now()+12000;
    do {
      const pages = await this.pages(signal);
      if (pages.length === 1 && pages[0].url === url && typeof pages[0].targetId === 'string') {
        this.target = pages[0].targetId; break;
      }
      if (pages.length > 1) throw invalid();
      await delay(80,undefined,{signal});
    } while (Date.now()<deadline);
    if (!this.target) throw invalid();
    const result = await this.call('Target.attachToTarget',{targetId:this.target,flatten:true},signal);
    if (typeof result.sessionId !== 'string' || !result.sessionId) throw offline();
    this.session = result.sessionId;
    await this.call('Page.enable',{},signal,true);
    // TargetInfo advertises the destination before its initial document commits.
    // Bind only once Chrome reports the corresponding real document and loader.
    do {
      const tree = await this.call('Page.getFrameTree',{},signal,true);
      const frame = obj(obj(tree.frameTree).frame);
      if (typeof frame.id === 'string' && typeof frame.loaderId === 'string' && frame.loaderId && sameFrameUrl(frame,url)) {
        this.frame = frame.id; this.loader = frame.loaderId;
        return;
      }
      await delay(80,undefined,{signal});
    } while (Date.now()<deadline);
    throw invalid();
  }
  async viewport(signal: AbortSignal): Promise<TouchViewport> {
    if (this.invalidated) throw invalid();
    const pages = await this.pages(signal);
    if (pages.length !== 1 || pages[0].targetId !== this.target || pages[0].url !== this.url) {
      this.invalidated = true; throw invalid();
    }
    const [geometry,window] = await Promise.all([
      this.call('Page.getLayoutMetrics',{},signal,true), this.call('Browser.getWindowForTarget',{targetId:this.target},signal),
    ]);
    if (this.invalidated) throw invalid();
    const v = obj(geometry.cssVisualViewport);
    if (typeof v.clientWidth !== 'number' || typeof v.clientHeight !== 'number' || v.scale !== 1 ||
      v.offsetX !== 0 || v.offsetY !== 0 || !(v.clientWidth>=1 && v.clientWidth<=65535 && v.clientHeight>=1 && v.clientHeight<=65535))
      throw new ComputerError('browser_touch_viewport','请还原游戏页面的缩放手势后重试。');
    return {width:Math.floor(v.clientWidth),height:Math.floor(v.clientHeight),minimized:obj(window.bounds).windowState==='minimized'};
  }
  async contact(type: 'touchStart'|'touchMove'|'touchEnd'|'touchCancel', x: number, y: number, signal: AbortSignal) {
    if (this.invalidated) throw invalid();
    const touchPoints = type === 'touchStart' || type === 'touchMove' ? [{id:1,x,y,radiusX:1,radiusY:1,force:.5}] : [];
    await this.call('Input.dispatchTouchEvent',{type,touchPoints},signal,true);
  }
  close(): Promise<void> {
    this.closing ??= this.shutdown().catch(error=>{this.closing=undefined;throw error;});
    return this.closing;
  }
  private async shutdown() {
    const alive = () => this.child.exitCode === null && this.child.signalCode === null;
    if (alive()) {
      try { await this.call('Browser.close',{},AbortSignal.timeout(600)); } catch { /* Browser can close the pipe before replying. */ }
      this.input.destroy();
      await Promise.race([this.exited,delay(1500,undefined,{ref:false})]);
      if (alive()) this.child.kill();
    }
    if (!await Promise.race([this.exited.then(()=>true),delay(2000,false,{ref:false})]))
      throw new ComputerError('browser_touch_cleanup','未确认专用 Chrome 已退出，请关闭该窗口后重试。');
  }
}

export function launchTouchBrowser(profile: string, url: string): TouchBrowser {
  if (process.platform !== 'win32') throw offline();
  const candidates = [process.env.ProgramW6432, process.env.ProgramFiles,process.env['ProgramFiles(x86)'],process.env.LOCALAPPDATA];
  const exe = candidates.filter((dir): dir is string => !!dir).map(dir=>join(dir,'Google','Chrome','Application','chrome.exe')).find(existsSync);
  if (!exe) throw offline();
  // Chrome inherits two anonymous pipes. The user-selected page receives no debugger URL or TCP listener.
  const child = spawn(exe,['--remote-debugging-pipe','--user-data-dir='+profile,'--app='+url,
    '--touch-events=enabled','--window-size=960,800','--no-first-run','--no-default-browser-check',
    '--disable-background-mode','--disable-background-networking','--disable-sync','--disable-extensions'],
    {shell:false,windowsHide:false,stdio:['ignore','ignore','ignore','pipe','pipe']});
  return new PipeBrowser(child);
}
