/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { temporaryDirectory } from './temporary-directory.ts';
import { BrowserTouchController } from '../src/browser-touch.ts';
import type { TouchBrowser } from '../src/browser-touch-pipe.ts';

const signal = new AbortController().signal;
const url = 'https://example.test/board';
const drag = {x:10,y:15,toX:60,toY:70,durationMs:100};
function deferred<T>() {
  let resolve!: (value: T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}

async function fixture(t: TestContext) {
  const root = await temporaryDirectory(t);
  const events: {type:string;x:number;y:number}[] = [];
  const closed = deferred<void>();
  let changed=false, failMove=false, failCancel=false, minimized=false, width=240;
  const browser: TouchBrowser = {
    exited:closed.promise,
    async attach(value) { assert.equal(value,url); },
    async viewport() { if(changed)throw Error('detached'); return {width,height:180,minimized}; },
    async contact(type,x,y) {
      events.push({type,x,y});
      if(type==='touchMove' && failMove || type==='touchCancel' && failCancel) throw Error('lost reply');
    },
    async close(){closed.resolve();}
  };
  const controller = new BrowserTouchController({profileRoot:root},()=>browser);
  t.after(()=>controller.close());
  return {root,controller,events,change:()=>{changed=true},fail:(cancel=false)=>{failMove=true;failCancel=cancel;},
    minimize:()=>{minimized=true;},resize:()=>{width--;},externalClose:()=>closed.resolve()};
}
test('owner-created session rejects stale IDs, invalid game URLs and points off the viewport before issuing contact',async t=>{
  const f=await fixture(t);
  for(const bad of ['file:///C:/game.html','chrome://settings','javascript:alert(1)','http://alice:secret@example.test/','http://example.test/\n'])
    await assert.rejects(f.controller.open(bad,signal),/HTTP/);
  assert.deepEqual(await readdir(f.root),[]);
  const session=await f.controller.open(url,signal);
  assert.deepEqual(await f.controller.status(signal),session);
  await assert.rejects(f.controller.open(url,signal),/已有/);
  await assert.rejects(f.controller.close(randomUUID()),/关闭或被替换/);
  await assert.rejects(f.controller.perform({...drag,sessionId:randomUUID()},signal),/关闭或被替换/);
  for(const bad of [{x:-1},{toX:240},{toY:Infinity},{x:NaN},{durationMs:99},{durationMs:5001},{toX:drag.x,toY:drag.y}])
    await assert.rejects(f.controller.perform({...drag,...bad,sessionId:session.sessionId},signal));
  assert.deepEqual(f.events,[]);
  f.minimize();
  await assert.rejects(f.controller.perform({...drag,sessionId:session.sessionId},signal),/恢复/);
  assert.deepEqual(f.events,[]);
  await f.controller.close(session.sessionId);
  assert.equal(await f.controller.status(signal),null);
  assert.deepEqual(await readdir(f.root),[]);
});
test('one contact reaches the selected endpoint, releases, and produces a submitted receipt',async t=>{
  const f=await fixture(t), s=await f.controller.open(url,signal);
  assert.deepEqual(await f.controller.perform({...drag,...s},signal),{gesture:'drag',durationMs:100,status:'submitted'});
  assert.deepEqual(f.events[0],{type:'touchStart',x:10,y:15});
  assert.deepEqual(f.events.at(-2),{type:'touchMove',x:60,y:70});
  assert.equal(f.events.at(-1)?.type,'touchEnd');
  assert.equal(f.events.filter(e=>e.type==='touchStart').length,1);
  assert.equal(f.events.filter(e=>e.type==='touchEnd').length,1);
});
test('interrupted drag cancels only its contact and retires the browser if cancellation cannot be verified',async t=>{
  for(const cancelFails of [false,true]){
    const f=await fixture(t),s=await f.controller.open(url,signal);
    f.fail(cancelFails);
    await assert.rejects(f.controller.perform({...drag,...s},signal),/部分提交/);
    assert.deepEqual(f.events.map(e=>e.type),['touchStart','touchMove','touchCancel']);
    assert.equal((await f.controller.status(signal))?.sessionId,cancelFails?undefined:s.sessionId);
  }
});
test('navigation invalidates a session and manually closing the window releases its owned profile',async t=>{
  const f=await fixture(t);await f.controller.open(url,signal);f.change();
  assert.equal(await f.controller.status(signal),null);
  assert.deepEqual(await readdir(f.root),[]);
  const other=await fixture(t);await other.controller.open(url,signal);other.externalClose();
  await delay(5);assert.equal(await other.controller.status(signal),null);
  assert.deepEqual(await readdir(other.root),[]);
});
test('startup errors remove the allocated profile and failed close remains retriable',async t=>{
  const root=await temporaryDirectory(t);
  const missing=new BrowserTouchController({profileRoot:root},()=>{throw Error('missing executable');});
  await assert.rejects(missing.open(url,signal),/未能启动/);
  assert.deepEqual(await readdir(root),[]);
  let attempts=0;
  const controller=new BrowserTouchController({profileRoot:root},()=>({
    exited:new Promise<void>(()=>{}),
    async attach(){},async viewport(){return {width:100,height:100,minimized:false};},async contact(){},
    async close(){if(++attempts===1)throw Error('still closing');},
  }));
  const session=await controller.open(url,signal);
  await assert.rejects(controller.close(session.sessionId),/still closing/);
  assert.equal((await readdir(root)).length,1);
  await controller.close(session.sessionId);
  assert.deepEqual(await readdir(root),[]);
});
test('Windows dedicated Chrome receives trusted touch through private pipes and retires a navigated target',{
  skip: process.platform!=='win32'||process.env.WHALELIFE_TEST_BROWSER_TOUCH!=='1',timeout:30000
},async t=>{
  const profileRoot=await temporaryDirectory(t);
  const game='/'+randomUUID(), received=deferred<string>();
  const server=createServer((req,res)=>{
    if(req.url===game+'/events' && req.method==='POST'){
      let body='';req.setEncoding('utf8');req.on('data',piece=>{body+=piece});req.on('end',()=>{res.end('ok');received.resolve(body)});return;
    }
    if(req.url!==game){res.writeHead(404);res.end();return;}
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
    res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>WhaleLife browser touch test</title>'+
      '<style>html,body{height:100%;margin:0;touch-action:none}</style><body>'+
      '<script>const events=[];for(const kind of ["pointerdown","pointermove","pointerup"]){window.addEventListener(kind,e=>{'+
      'events.push([e.type,e.pointerType,e.isTrusted,e.clientX,e.clientY]);if(kind==="pointerup"){'+
      'fetch(location.pathname+"/events",{method:"POST",body:JSON.stringify(events)}).then(()=>location.hash="changed")}})}<\/script>');
  });
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const addr=server.address();assert(addr&&typeof addr==='object');
  const controller=new BrowserTouchController({profileRoot});
  try{
    const s=await controller.open('http://127.0.0.1:'+addr.port+game,signal);
    const profiles=await readdir(profileRoot);assert.equal(profiles.length,1);
    assert.equal(existsSync(join(profileRoot,profiles[0],'DevToolsActivePort')),false);
    const result=await controller.perform({...drag,...s,durationMs:320},signal);
    assert.equal(result.status,'submitted');
    const data=await Promise.race([received.promise,delay(3000,'',{ref:false})]);
    assert(data,'No receipt from the game');
    const rows=JSON.parse(data) as [string,string,boolean,number,number][];
    const touch=rows.filter(e=>e[1]==='touch');
    assert.equal(touch[0][0],'pointerdown');
    assert.deepEqual(touch.at(-1),['pointerup','touch',true,60,70]);
    assert(touch.some(e=>e[0]==='pointermove'));
    assert(touch.every(e=>e[2]===true));
    await delay(180);
    assert.equal(await controller.status(signal),null);
  }finally{await controller.close();}
  assert.deepEqual(await readdir(profileRoot),[]);
});
