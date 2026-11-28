/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { temporaryDirectory } from './temporary-directory.ts';

// Exercise the shipping C# entry point without showing the arrow or posting
// mouse messages. All inputs are either rejected, releases without a prior
// DOWN, or an ordinary pipe close.
test('native pointer executable validates its own wire protocol', { skip: process.platform !== 'win32' }, async t => {
  const exe = join(await temporaryDirectory(t), 'DesktopPointer.exe');
  const compiler = join(process.env.SystemRoot!, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const source = fileURLToPath(new URL('../native/DesktopPointer.cs', import.meta.url));
  const build = spawnSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/optimize+',
    '/reference:System.Drawing.dll', '/reference:System.Windows.Forms.dll',
    '/reference:System.Web.Extensions.dll', '/out:' + exe, source], { encoding: 'utf8', windowsHide: true });
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stdout + build.stderr);

  function run(input: string, args: string[] = []) {
    const result = spawnSync(exe, args, { input, encoding: 'utf8', windowsHide: true, timeout: 8000 });
    assert.ifError(result.error);
    assert.equal(result.stderr, '');
    const frames = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    return { status: result.status, frames };
  }
  const denied = run('', ['--window', 'untrusted-window']);
  assert.equal(denied.status, 1);
  assert.deepEqual(denied.frames, [{ ready: false, error: '鼠标控制指令无效。' }]);

  const eof = run('');
  if (!eof.frames[0].ready) {
    assert.equal(eof.status, 1);
    assert.ok(['请从普通用户权限启动鲸鲸以控制桌面鼠标。', '当前未处于可用的普通 Windows 输入桌面。',
      '当前桌面或窗口不支持独立鼠标输入。'].includes(eof.frames[0].error));
  }
  await t.test('EOF, rejected fields and interrupted cleanup on a normal Windows desktop',
    { skip: eof.frames[0].ready ? false : 'normal user input desktop unavailable' }, () => {
      assert.equal(eof.status, 0);
      assert.equal(eof.frames.length, 1);
      assert.ok(eof.frames[0].screens.length > 0);
      for (const { x, y, w, h } of eof.frames[0].screens) {
        assert.ok([x, y, w, h].every(Number.isInteger) && w > 0 && h > 0);
      }
      const requests = [
        { id: 1, op: 'button', button: 'left', down: false },
        { id: 2, op: 'button', button: 'right', down: false, window: 0 },
        { id: 3, op: 'wheel', delta: 0 },
        { id: 4, op: 'button', button: 'middle', down: false },
        { id: 5, op: 'close' },
      ];
      const session = run(requests.map(frame => JSON.stringify(frame) + '\n').join(''));
      assert.equal(session.status, 0);
      assert.deepEqual(session.frames.slice(1), [
        { id: 1, ok: true },
        { id: 2, ok: false, error: '鼠标控制指令无效。' },
        { id: 3, ok: false, error: '本次指针连接已停止操作，只能释放。' },
        { id: 4, ok: true },
        { id: 5, ok: true },
      ]);
      const oversized = run('x'.repeat(513) + '\n');
      assert.equal(oversized.status, 1);
      assert.equal(oversized.frames.length, 1);
    });
});
