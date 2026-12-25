/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaults, SettingsStore, validateSettings } from '../src/settings.ts';
import { CAPABILITIES, ComputerError } from '../src/types.ts';

test('settings deny every capability by default and reject unsafe paths or unknown grants', () => {
  const value = defaults('D:\\synthetic\\workspace');
  assert.ok(Object.values(value.grants).every(v => v === false));
  assert.equal(value.executionMode,'sandbox');
  assert.equal(value.grants.mouseControl,false);
  for (const workspace of ['\\\\server\\share', 'D:\\', 'D:\\test\\..\\private', 'D:\\file:stream', 'relative', 'D:\\trailing.', 'D:\\aux', 'D:\\safe\\COM1'])
    assert.throws(() => validateSettings({ ...value, workspace }));
  assert.throws(() => validateSettings({ ...value, grants: { ...value.grants, unrestricted: true } }));
});

test('upgrading a granted executor keeps the sandbox until a valid mode is saved, including across reloads', async () => {
  const {executionMode: _mode,...legacy} = defaults('D:\\synthetic\\workspace');
  legacy.scope = 'all'; legacy.grants.execute = true;
  const writes: unknown[] = [];
  const load = (stored: unknown) => SettingsStore.load(legacy.workspace,stored,async row => { writes.push(structuredClone(row)); });
  let store = await load({revision:9,settings:legacy});
  assert.deepEqual(store.snapshot(),{revision:9,settings:{...legacy,executionMode:'sandbox'}});
  await assert.rejects(store.save(9,legacy),ComputerError);
  for (const executionMode of [null,true,1,'LOCAL','']) {
    const settings = {...legacy,executionMode};
    await assert.rejects(load({revision:9,settings}),ComputerError);
    await assert.rejects(store.save(9,settings),ComputerError);
  }
  assert.equal(writes.length,0);
  for (const executionMode of ['local','sandbox']) {
    const {revision,settings} = store.snapshot();
    await store.save(revision,{...settings,executionMode});
    store = await load(writes.at(-1));
    assert.deepEqual(store.snapshot(),{revision:revision+1,settings:{...legacy,executionMode}});
  }
  assert.equal(writes.length,2);
});

test('persisted legacy settings only gain a disabled mouse grant and retain their revision and choices', async () => {
  const value = defaults('D:\\synthetic\\workspace');
  value.grants.read = true; value.grants.write = true; value.grants.execute = true;
  value.scope = 'all'; value.backupKeepDays = 91; value.taskTimeoutSeconds = 45;
  const {mouseControl: _mouseControl,...legacyGrants} = value.grants;
  const legacy = {...value,grants:legacyGrants};
  const stored = {revision:27,settings:legacy}, original = structuredClone(stored);
  const writes: unknown[] = [];
  const store = await SettingsStore.load('D:\\other\\default',stored,async row => { writes.push(row); });
  assert.deepEqual(store.snapshot(),{revision:27,settings:{...value,grants:{...legacyGrants,mouseControl:false}}});
  assert.deepEqual(stored,original);
  assert.equal(writes.length,0,'loading must not overwrite a stored configuration');
  assert.throws(() => validateSettings(legacy),ComputerError);
  await assert.rejects(store.save(27,legacy),ComputerError);
  const next = store.snapshot(); next.settings.grants.mouseControl = true;
  await store.save(next.revision,next.settings);
  assert.equal(store.snapshot().settings.grants.mouseControl,true);
  assert.equal(store.snapshot().revision,28);
  assert.deepEqual(writes,[store.snapshot()]);
});

test('legacy migration never repairs missing old grants or corrupt settings and retains an explicit mouse choice', async () => {
  const value = defaults('D:\\synthetic\\workspace');
  const {mouseControl: _mouseControl,...legacyGrants} = value.grants;
  const legacy = {...value,grants:legacyGrants};
  let writes = 0;
  const persist = async () => { writes++; };
  for (const key of CAPABILITIES.filter(key => key !== 'mouseControl' && key !== 'browserTouch')) {
    const missing: Record<string,unknown> = {...legacyGrants}; delete missing[key];
    await assert.rejects(SettingsStore.load('D:\\default\\workspace',{revision:1,settings:{...legacy,grants:missing}},persist),ComputerError);
    await assert.rejects(SettingsStore.load('D:\\default\\workspace',{revision:1,settings:{...legacy,grants:{...legacyGrants,[key]:'true'}}},persist),ComputerError);
  }
  for (const settings of [
    {...legacy,workspace:'relative'}, {...legacy,scope:'everywhere'}, {...legacy,version:2},
    {...legacy,backupKeepDays:0}, {...legacy,taskTimeoutSeconds:undefined}, {...legacy,extra:true},
    {...legacy,grants:null}, {...legacy,grants:{...legacyGrants,unknown:true}},
    ...[undefined,null,'false',0].map(mouseControl => ({...legacy,grants:{...legacyGrants,mouseControl}})),
    ...[undefined,null,'false',0].map(browserTouch => ({...legacy,grants:{...legacyGrants,browserTouch}})),
  ]) await assert.rejects(SettingsStore.load('D:\\default\\workspace',{revision:1,settings},persist),ComputerError);
  await assert.rejects(SettingsStore.load('D:\\default\\workspace',{revision:-1,settings:legacy},persist),ComputerError);
  for (const mouseControl of [false,true]) {
    const settings = {...value,grants:{...value.grants,mouseControl}};
    const store = await SettingsStore.load('D:\\default\\workspace',{revision:3,settings},persist);
    assert.deepEqual(store.snapshot(),{revision:3,settings});
  }
  assert.equal(writes,0);
});

test('browser touch stays off when upgrading either legacy settings format, including an authorised desktop mouse', async () => {
  const current = defaults('D:\\fixture\\workspace');
  const {mouseControl, browserTouch, ...original} = current.grants;
  for (const grants of [original, {...original,mouseControl:true}]) {
    const settings = {...current,grants};
    const restored = await SettingsStore.load(current.workspace,{revision:17,settings},async () => assert.fail('unexpected save'));
    assert.deepEqual(restored.snapshot(),{revision:17,settings:{...current,grants:{mouseControl,browserTouch:false,...grants}}});
    assert.throws(() => validateSettings(settings),ComputerError);
  }
});

test('settings conflicts and persistence failure do not silently change authorization', async () => {
  let fail = false, persisted: unknown;
  const store = await SettingsStore.load('D:\\synthetic\\workspace', {}, async row => { if (fail) throw Error('synthetic save failure'); persisted = row; });
  const before = store.snapshot();
  before.settings.grants.write = true;
  assert.equal(store.snapshot().settings.grants.write, false);
  await store.save(0, before.settings);
  assert.ok(persisted); assert.equal(store.snapshot().settings.grants.write, true);
  await assert.rejects(() => store.save(0, before.settings), /其他窗口/);
  fail = true; const next = store.snapshot(); next.settings.grants.write = false; next.settings.executionMode = 'local';
  await assert.rejects(() => store.save(next.revision, next.settings), /synthetic/);
  assert.equal(store.snapshot().settings.grants.write, true);
  assert.equal(store.snapshot().settings.executionMode,'sandbox');
});
