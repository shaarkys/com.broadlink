'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

let files, failWrites = false;
const logs = [];
const missing = () => Object.assign(new Error('Mock filesystem ENOENT'), { code: 'ENOENT' });
const fakeFs = { promises: {
  async readFile(path) { if (!files.has(path)) throw missing(); return files.get(path); },
  async writeFile(path, data) { if (failWrites) throw Object.assign(new Error('Mock ENOSPC'), { code: 'ENOSPC' }); files.set(path, data); },
  async rename(source, target) { files.set(target, files.get(source)); files.delete(source); },
  async unlink(path) { if (!files.has(path)) throw missing(); files.delete(path); },
} };
const originalLoad = Module._load;
let DataStore, classes;
try {
  Module._load = function (request, ...args) {
    if (request === 'fs') return fakeFs;
    if (request.includes('BroadlinkUtils')) return class { debugLog(_device, message) { logs.push(message); } };
    return originalLoad.call(this, request, ...args);
  };
  DataStore = require('../lib/DataStore');
} finally { Module._load = originalLoad; }
try {
  // The drivers reuse the cached DataStore module above, which uses the mock filesystem.
  Module._load = function (request, ...args) {
    if (request === 'homey') return { Device: class {}, Driver: class {} };
    return originalLoad.call(this, request, ...args);
  };
  classes = ['RM3_mini', 'RM_pro', 'RM_plus', 'RM4_pro', 'RM4_mini'].map(name => [name, require(`../drivers/${name}/device`)]);
} finally { Module._load = originalLoad; }

const file = name => `/userdata/${name}.json`;
const stored = (name = 'mock') => JSON.parse(files.get(file(name)));
const legacy = (...names) => JSON.stringify(names.map((name, i) => ({ name, cmd: { 0: i + 1, 1: 9 } })));
async function load(content, name = 'mock') {
  files = new Map([[file(name), content]]);
  const store = new DataStore(name, {}); await store.readCommands(); return store;
}

test('legacy command files get stable IDs once, persisted and unchanged on later reads', async () => {
  const store = await load(legacy('tv on', 'tv off'));
  const ids = store.dataArray.map(command => command.id);
  assert.equal(new Set(ids).size, 2); ids.forEach(id => assert.match(id, /^[0-9a-f]{16}$/));
  assert.deepEqual(stored().map(command => command.id), ids);
  assert.deepEqual(stored().map(command => [...Object.values(command.cmd)]), [[1, 9], [2, 9]]);
  const content = files.get(file('mock'));
  const again = new DataStore('mock', {}); await again.readCommands();
  assert.deepEqual(again.dataArray.map(command => command.id), ids);
  assert.equal(files.get(file('mock')), content);
});

test('a missing command file stays missing on read', async () => {
  files = new Map(); const store = new DataStore('empty', {}); await store.readCommands();
  assert.deepEqual(store.dataArray, []); assert.equal(files.has(file('empty')), false);
});

test('rename keeps the ID and resolves new, legacy and previous-name Flow arguments', async () => {
  const store = await load(legacy('tv on'));
  const [{ id }] = store.getFlowAutocompleteList();
  assert.equal(await store.renameCommand('tv on', 'TV power'), true);
  assert.equal(store.dataArray[0].id, id);
  assert.deepEqual(stored()[0].previousNames, ['tv on']);
  assert.equal(store.resolveCommand({ id, name: 'tv on' }).name, 'TV power');
  assert.equal(store.resolveCommand({ name: 'tv on' }).id, id);
  assert.equal(store.resolveCommand({ name: 'TV power' }).id, id);
  assert.equal(await store.renameCommand('TV power', 'Power'), true);
  assert.equal(store.resolveCommand({ name: 'tv on' }).id, id);
  assert.equal(store.resolveCommand({ name: 'TV power' }).id, id);
  assert.equal(await store.renameCommand('Power', 'tv on'), true);
  assert.deepEqual(store.dataArray[0].previousNames, ['TV power', 'Power']);
});

test('a current name wins over a previous name and reclaims it', async () => {
  const store = await load(legacy('tv on', 'other'));
  const renamedId = store.dataArray[0].id;
  await store.renameCommand('tv on', 'TV power');
  assert.equal(await store.renameCommand('other', 'tv on'), true);
  assert.equal(store.resolveCommand({ name: 'tv on' }).name, 'tv on');
  assert.equal(store.dataArray.find(command => command.id === renamedId).previousNames, undefined);
  assert.equal(await store.addCommand('extra', new Uint8Array([3])), true);
  assert.match(store.dataArray[2].id, /^[0-9a-f]{16}$/);
  assert.equal(new Set(store.dataArray.map(command => command.id)).size, 3);
});

test('unknown IDs fall back to the name and deleted commands raise an actionable error', async () => {
  const store = await load(legacy('tv on'));
  // For example, a Flow made with IDs after the file was rewritten by an older app version.
  assert.equal(store.resolveCommand({ id: 'deadbeefdeadbeef', name: 'tv on' }).name, 'tv on');
  await store.deleteCommand('tv on');
  assert.equal(store.resolveCommand({ name: 'tv on' }), null);
  assert.throws(() => store.requireFlowCommand({ name: 'tv on' }), /"tv on" was not found.*select the command again/);
  assert.throws(() => store.requireFlowCommand(undefined), /not found/);
});

test('specific-command triggers match by ID, including legacy arguments after a rename', async () => {
  const store = await load(legacy('tv on', 'tv off'));
  const [on, off] = store.dataArray.map(command => command.id);
  await store.renameCommand('tv on', 'Power');
  const sent = { variable: 'Power', id: on };
  assert.equal(store.matchesFlowCommand({ name: 'tv on' }, sent), true);
  assert.equal(store.matchesFlowCommand({ id: on, name: 'tv on' }, sent), true);
  assert.equal(store.matchesFlowCommand({ id: off, name: 'tv off' }, sent), false);
  assert.equal(store.matchesFlowCommand({ name: 'tv off' }, sent), false);
  assert.equal(store.matchesFlowCommand({ name: 'gone' }, sent), false);
  assert.equal(store.matchesFlowCommand({ name: 'Power' }, { variable: 'Power' }), true);
});

test('restore keeps backup IDs, reuses current IDs for old backups and repairs duplicates', async () => {
  const store = await load(legacy('tv on', 'tv off'));
  const [on, off] = store.dataArray.map(command => command.id);
  store.dataArray = [{ name: 'tv off', cmd: new Uint8Array([5]) }, { name: 'new', cmd: new Uint8Array([6]) }];
  await store.storeCommands();
  assert.equal(store.dataArray[0].id, off); assert.notEqual(store.dataArray[1].id, on);
  store.dataArray = [
    { id: 'kept-id', name: 'a', cmd: new Uint8Array([1]), previousNames: ['old a', 'b', '', 5] },
    { id: 'kept-id', name: 'b', cmd: new Uint8Array([2]) },
    { id: 'not valid!', name: 'c', cmd: new Uint8Array([3]) },
  ];
  await store.storeCommands();
  const [a, b, c] = stored();
  assert.equal(a.id, 'kept-id'); assert.deepEqual(a.previousNames, ['old a']);
  assert.match(b.id, /^[0-9a-f]{16}$/); assert.match(c.id, /^[0-9a-f]{16}$/);
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
});

test('previous names are bounded', async () => {
  const store = await load(legacy('n0'));
  for (let i = 1; i <= 25; i++) assert.equal(await store.renameCommand(`n${i - 1}`, `n${i}`), true);
  assert.equal(store.dataArray[0].previousNames.length, 20);
  assert.equal(store.resolveCommand({ name: 'n24' }).name, 'n25');
  assert.equal(store.resolveCommand({ name: 'n4' }), null);
});

for (const [name, Device] of classes) {
  test(`${name} Flow cards use stable IDs and keep legacy name-only Flows working after rename`, async () => {
    const store = await load(legacy('tv on', 'tv off'), name);
    const triggers = [], sent = [];
    const send = async data => { sent.push([...data]); return { error: 0 }; };
    const dev = Object.assign(Object.create(Device.prototype), {
      dataStore: store, _utils: { debugLog() {} }, error() {},
      getData: () => ({ devtype: String(name === 'RM4_pro' ? 0x520b : 0x2737) }),
      _communicate: { send_IR_RF_data: send, send_IR_RF_data_rm4pro: send, send_IR_RF_data_rm4mini: send },
      _withAuthentication: action => action(), _assertConnection() {}, _assertLocalOperation() {},
      driver: new Proxy({}, { get: (_, key) => ({ trigger: async (_device, tokens, state) => { triggers.push([key, tokens, state]); } }) }),
    });
    const list = dev.onAutoComplete();
    assert.deepEqual(list.map(item => item.name), ['tv off', 'tv on']);
    const tvOn = list[1];
    assert.equal(tvOn.id, store.dataArray[0].id);

    await store.renameCommand('tv on', 'TV power');
    assert.equal(await dev.executeCommand({ variable: tvOn }), true);
    assert.equal(await dev.executeCommand({ variable: { name: 'tv on' } }), true);
    assert.deepEqual(sent, [[1, 9], [1, 9]]);
    await new Promise(resolve => setImmediate(resolve));
    const specific = triggers.filter(([key]) => /specific/.test(key)).map(([, , state]) => state);
    const any = triggers.filter(([key]) => /any/.test(key)).map(([, tokens]) => tokens);
    assert.deepEqual(specific, [{ variable: 'TV power', id: tvOn.id }, { variable: 'TV power', id: tvOn.id }]);
    assert.deepEqual(any, [{ CommandSent: 'TV power' }, { CommandSent: 'TV power' }]);
    assert.equal(await dev.check_condition_specific_cmd_sent({ variable: { name: 'tv on' } }, specific[0]), true);
    assert.equal(await dev.check_condition_specific_cmd_sent({ variable: list[0] }, specific[0]), false);

    await store.deleteCommand('TV power');
    await assert.rejects(dev.executeCommand({ variable: tvOn }), /select the command again/);
    assert.equal(sent.length, 2);
  });
}

test('IDs are derived from the command code, so a downgrade and re-upgrade keeps them even after a rename', async () => {
  const store = await load(legacy('tv on', 'tv off'));
  const ids = store.dataArray.map(command => command.id);
  // An older app version rewrites the file with name and code only, and the user renames a command there.
  const downgraded = stored().map(({ name, cmd }) => ({ name: name === 'tv on' ? 'TV power' : name, cmd }));
  const again = await load(JSON.stringify(downgraded));
  assert.deepEqual(again.dataArray.map(command => command.id), ids);
  assert.equal(again.resolveCommand({ id: ids[0], name: 'tv on' }).name, 'TV power');
});

test('IDs stay the same after a restart when storing them failed', async () => {
  files = new Map([[file('mock'), legacy('tv on')]]);
  failWrites = true;
  const first = new DataStore('mock', {});
  try { await first.readCommands(); } finally { failWrites = false; }
  assert.equal(files.get(file('mock')), legacy('tv on'));
  assert.ok(logs.some(message => /migration could not be stored; it is retried/.test(message)));
  const second = new DataStore('mock', {}); await second.readCommands();
  assert.equal(second.dataArray[0].id, first.dataArray[0].id);
  assert.equal(stored()[0].id, first.dataArray[0].id);
});

test('identical codes under different names get distinct IDs', async () => {
  const store = await load(JSON.stringify([{ name: 'a', cmd: { 0: 1 } }, { name: 'b', cmd: { 0: 1 } }]));
  const [a, b] = store.dataArray.map(command => command.id);
  assert.match(a, /^[0-9a-f]{16}$/); assert.equal(b, `${a}-2`);
});

test('logs name the command ID for migration, add, rename, delete and Flow fallbacks', async () => {
  logs.length = 0;
  const store = await load(legacy('tv on'));
  const { id } = store.dataArray[0];
  assert.ok(logs.some(message => message.includes('migration started') && message.includes(`"tv on" -> ${id}`)));
  await store.renameCommand('tv on', 'Power');
  assert.ok(logs.some(message => message.includes(`Command ID ${id} renamed from "tv on" to "Power"`)));
  store.resolveCommand({ name: 'tv on' });
  assert.ok(logs.some(message => message.includes(`previous name "tv on" resolved to "Power" (ID ${id})`)));
  store.resolveCommand({ id, name: 'tv on' });
  assert.ok(logs.some(message => message.includes(`Flow command ID ${id} ("tv on" in the Flow card) is now named "Power"`)));
  await store.addCommand('extra', new Uint8Array([7]));
  assert.ok(logs.some(message => new RegExp(`Command "extra" stored with ID ${store.dataArray[1].id}`).test(message)));
  await store.deleteCommand('Power');
  assert.ok(logs.some(message => message.includes(`Command "Power" (ID ${id}) deleted`)));
  assert.throws(() => store.requireFlowCommand({ id, name: 'Power' }));
  assert.ok(logs.some(message => message.includes(`Flow command "Power" (ID ${id}) not found`)));
});
