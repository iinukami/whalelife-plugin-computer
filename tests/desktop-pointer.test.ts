/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { DesktopPointerClient } from '../src/desktop-pointer.ts';

// Real anonymous pipes and process lifetime, with no desktop input or filesystem fixture.
const ready = {ready:true,screens:[{x:-200,y:0,w:120,h:160},{x:0,y:0,w:320,h:200}]};
const live = () => new AbortController().signal;
function fixture(t: TestContext, respond: string, initial = 'send('+JSON.stringify(ready)+');', timeoutMs = 1200) {
  let child: ChildProcess | undefined;
  let launches = 0;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const done = new Promise(resolve => child!.once('close',resolve));
      child.kill(); await done;
    }
  });
  const source = `import {createInterface} from 'node:readline';
    const send = frame => process.stdout.write(JSON.stringify(frame)+'\\n');
    let count=0;
    ${initial}
    createInterface({input:process.stdin}).on('line', line => {
      const m=JSON.parse(line);count++;
      ${respond}
    });`;
  const client = new DesktopPointerClient(() => {
    launches++;
    const p = spawn(process.execPath,['--input-type=module','-e',source],{
      windowsHide:true,stdio:['pipe','pipe','ignore'],
    });
    child=p;
    return p;
  },timeoutMs);
  return {client, launches:()=>launches, child:()=>child};
}

test('one lazy helper handles exact move, button and wheel messages and exits after acknowledged close', async t => {
  const expected = [
    {id:1,op:'move',x:-190,y:2}, {id:2,op:'button',button:'right',down:true},
    {id:3,op:'button',button:'right',down:false}, {id:4,op:'wheel',delta:-120}, {id:5,op:'close'},
  ];
  const f = fixture(t,`send({id:m.id,ok:JSON.stringify(m)===JSON.stringify(${JSON.stringify(expected)}[count-1])});`);
  assert.equal(f.launches(),0);
  const seat = await f.client.begin(live());
  assert.equal(f.launches(),1);
  seat.validatePoint(-200,0); seat.validatePoint(319,199);
  for (const [x,y] of [[-201,0],[-80,0],[-1,0],[0,200],[320,2],[1.1,1],[NaN,0]]) {
    assert.throws(()=>seat.validatePoint(x,y),/范围/);
    await assert.rejects(seat.move(x,y,live()),/范围/);
  }
  await seat.move(-190,2,live());
  await seat.button('right',true,live()); await seat.button('right',false,live());
  await seat.wheel(-120,live());
  const closing = seat.dispose();
  assert.strictEqual(seat.dispose(),closing);
  await closing;
  assert.equal(seat.closed,true); assert.equal(f.child()?.exitCode,0);
  await assert.rejects(seat.move(1,1,live()));
});

test('aborted startup does not launch a helper; abort during handshake retires the process', async t => {
  const f = fixture(t,'','');
  await assert.rejects(f.client.begin(AbortSignal.abort()));
  assert.equal(f.launches(),0);
  const a = new AbortController();
  const starting = f.client.begin(a.signal); a.abort();
  await assert.rejects(starting,/无法启动/);
  assert.equal(f.child()?.exitCode,0);
});

test('startup rejects malformed monitor geometry, bad framing and a premature helper exit', async t => {
  for (const initial of [
    'send({ready:true,screens:[]});', 'send({ready:true,screens:[{x:0,y:0,w:0,h:40}]});',
    "process.stdout.write('x'.repeat(16400));", 'send({ready:false,error:"private startup detail"});', 'process.exit(4);',
  ]) {
    const f = fixture(t,'',initial);
    await assert.rejects(f.client.begin(live()), (e:Error)=>/无法启动/.test(e.message) && !e.message.includes('private'));
    assert.ok(f.child()?.exitCode !== null || f.child()?.signalCode !== null);
  }
});

test('a matching refusal retires the helper and reveals only recognised, static diagnostics', async t => {
  const reason = '目标窗口、位置或桌面已经改变，请重新核对位置。';
  for (const message of [reason,'private window title']) {
    const f = fixture(t,`send({id:m.id,ok:false,error:${JSON.stringify(message)}});`);
    const seat = await f.client.begin(live());
    await assert.rejects(seat.move(10,15,live()),(e:Error)=>/拒绝/.test(e.message) &&
      !e.message.includes('private') && e.message.includes(reason)===(message===reason));
    assert.equal(seat.closed,true);
    await assert.rejects(seat.dispose(),/未确认/);
    assert.equal(f.child()?.exitCode,0);
  }
});

test('missing, malformed and mismatched acknowledgements never replay a gesture or reuse the pipe', async t => {
  for (const respond of [
    '', 'send({id:m.id+1,ok:true});', 'send({id:m.id,ok:"yes"});', "process.stdout.write('{oops}\\n');", 'process.exit(3);',
  ]) {
    const f = fixture(t,respond,undefined,120);
    const seat = await f.client.begin(live());
    await assert.rejects(seat.button('left',true,live()),/不确定/);
    assert.equal(seat.closed,true);
    await assert.rejects(seat.wheel(120,live()));
    await assert.rejects(seat.dispose(),/未确认/);
    assert.equal(f.launches(),1);
    assert.ok(f.child()?.exitCode !== null || f.child()?.signalCode !== null);
  }
});

test('cancellation mid-command closes stdin, and an unresponsive child is bounded and terminated', async t => {
  const f = fixture(t,'setInterval(()=>{},60000);');
  const seat = await f.client.begin(live());
  const a = new AbortController();
  const pending = seat.move(0,0,a.signal);
  a.abort();
  await assert.rejects(pending,/不确定/);
  await assert.rejects(seat.dispose(),/未确认/);
  assert.ok(f.child()?.exitCode !== null || f.child()?.signalCode !== null);
});

test('successful close requires both an explicit receipt and a clean process exit', async t => {
  for (const respond of ['process.exit(0);','send({id:m.id,ok:true}); process.exitCode=7;']) {
    const f = fixture(t,respond); const seat = await f.client.begin(live());
    await assert.rejects(seat.dispose(),/未确认|不确定/);
  }
});

test('release during an outstanding command rejects that command even if its acknowledgement arrives later', async t => {
  const f = fixture(t,'setTimeout(()=>send({id:m.id,ok:true}),40);');
  const seat = await f.client.begin(live());
  const move = seat.move(1,1,live());
  const close = seat.dispose();
  await Promise.all([assert.rejects(move,/不确定/),assert.rejects(close,/未确认/)]);
  assert.equal(f.child()?.exitCode,0);
});
