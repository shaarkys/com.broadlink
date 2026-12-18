'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { createRequire } = require('node:module');
const { sortCommandNames, RC_CMD_VIEW_KEYS } = require('../lib/CommandOrder');

const root = path.join(__dirname, '..');
const tick = () => new Promise(resolve => setImmediate(resolve));
const names = ['cmd10', 'TV off', 'cmd2', 'aircon', 'Cmd1'];

test('display orders: saved, newest, natural case-insensitive A-Z and Z-A, without mutating the input', () => {
  const input = names.slice();
  assert.deepEqual(sortCommandNames(input, 'stored'), names);
  assert.deepEqual(sortCommandNames(input, undefined), names);
  assert.deepEqual(sortCommandNames(input, 'unknown'), names);
  assert.deepEqual(sortCommandNames(input, 'newest'), names.slice().reverse());
  assert.deepEqual(sortCommandNames(input, 'az'), ['aircon', 'Cmd1', 'cmd2', 'cmd10', 'TV off']);
  assert.deepEqual(sortCommandNames(input, 'za'), ['TV off', 'cmd10', 'cmd2', 'Cmd1', 'aircon']);
  assert.deepEqual(input, names);
  assert.deepEqual(sortCommandNames(null, 'az'), []);
  assert.deepEqual(RC_CMD_VIEW_KEYS, ['RcCmdOffset', 'RcCmdPage', 'RcCmdSort']);
});

// Minimal DOM for the settings page command list.
function element(tag) {
  const node = { tagName: tag, children: [], attributes: {}, listeners: {}, dataset: {}, disabled: false, className: '', value: '',
    appendChild(child) { this.children.push(child); return child; },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(type, handler) { this.listeners[type] = handler; } };
  let html = '';
  Object.defineProperty(node, 'innerHTML', { get: () => html, set: value => { html = value; node.children = []; } });
  return node;
}
function settingsPage() {
  const elements = { 'rf-command-list': element('div'), 'rf-usage': element('span'), 'rf-sort': element('select') };
  const stored = {};
  const Homey = { alert() {}, get: (key, done) => done(null, stored[key]), set: (key, value, done) => { stored[key] = value; done(null); } };
  const context = vm.createContext({ console: { error() {} }, setTimeout, clearTimeout, Homey,
    document: { getElementById: id => elements[id] || null, createElement: element } });
  vm.runInContext(fs.readFileSync(path.join(root, 'settings/js/settings.js'), 'utf8'), context);
  return { context, elements, stored, Homey, state: vm.runInContext('rfState', context) };
}
const rows = elements => elements['rf-command-list'].children;
const buttons = row => row.children[1].children;

test('settings page sort matches the device sort', () => {
  const { context } = settingsPage();
  for (const mode of ['stored', 'newest', 'az', 'za', 'other']) {
    assert.deepEqual(Array.from(context.sortCommandNames(names, mode)), sortCommandNames(names, mode));
  }
});

test('settings page shows compact labelled buttons and move arrows only in saved order', () => {
  const { context, elements, state } = settingsPage();
  state.selectedMac = 'mac'; state.commands = ['b', 'a', 'c'];
  context.renderCommands();
  assert.deepEqual(rows(elements).map(row => row.children[0].value), ['b', 'a', 'c']);
  const first = buttons(rows(elements)[0]);
  assert.deepEqual(first.map(button => button.attributes['aria-label']), ['Move "b" up', 'Move "b" down', 'Rename "b"', 'Generate Pronto Hex for "b"', 'Delete "b"']);
  assert.equal(first[0].disabled, true); assert.equal(first[1].disabled, false);
  assert.equal(buttons(rows(elements)[2])[1].disabled, true);
  assert.match(first[4].innerHTML, /^<svg/); assert.equal(first[3].textContent, 'Hex');
  assert.equal(first[2].disabled, true);
  const input = rows(elements)[0].children[0];
  input.value = 'renamed'; input.listeners.input();
  assert.equal(first[2].disabled, false);

  state.sort = 'az'; context.renderCommands();
  assert.deepEqual(rows(elements).map(row => row.children[0].value), ['a', 'b', 'c']);
  assert.deepEqual(buttons(rows(elements)[0]).map(button => button.attributes['aria-label']), ['Rename "a"', 'Generate Pronto Hex for "a"', 'Delete "a"']);
});

test('settings page remembers the chosen order and ignores unknown values', async () => {
  const page = settingsPage();
  page.state.selectedMac = 'mac'; page.state.commands = ['b', 'a'];
  page.context.onSortChange(page.Homey, 'za'); await tick();
  assert.equal(page.stored.rfCommandSort, 'za');
  page.context.onSortChange(page.Homey, 'bogus');
  assert.equal(page.state.sort, 'za');
  const reopened = settingsPage();
  reopened.stored.rfCommandSort = 'newest';
  await reopened.context.loadSortSetting(reopened.Homey);
  assert.equal(reopened.state.sort, 'newest'); assert.equal(reopened.elements['rf-sort'].value, 'newest');
  reopened.stored.rfCommandSort = 'invalid';
  const third = settingsPage(); third.stored.rfCommandSort = 'invalid';
  await third.context.loadSortSetting(third.Homey);
  assert.equal(third.state.sort, 'stored');
});

test('settings page move sends the command and offset, then reloads', async () => {
  const { context, state } = settingsPage();
  const actions = []; let loads = 0;
  context.callAction = async (_, action) => { actions.push(action); return { ok: true }; };
  context.loadCommands = async () => { loads++; };
  state.selectedMac = 'mac';
  await context.onMoveCommand('Power', -1);
  assert.deepEqual(JSON.parse(JSON.stringify(actions)), [{ type: 'moveCommand', mac: 'mac', cmdName: 'Power', offset: -1 }]);
  assert.equal(loads, 1);
});

test('app moveCommand action moves the stored command, refreshes settings and validates input', async () => {
  const filename = path.join(root, 'app.js');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports, process,
    require: name => name === 'homey' ? { App: class {}, Device: class { async setWarning() {} } } : localRequire(name) });
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  const app = new module.exports();
  const settings = new Map(); const calls = [];
  app.homey = { settings: { get: key => settings.get(key), set: async (key, value) => { settings.set(key, value); } } };
  const dataStore = { moveCommand: async (name, offset) => { calls.push(['move', name, offset]); return true; }, getCommandNameList: () => ['b', 'a'] };
  const device = { updateSettings: () => calls.push(['device settings']) };
  app.getRfStore = async () => ({ dataStore, device });
  settings.set('rfManagerAction', { type: 'moveCommand', mac: 'mac', cmdName: 'a', offset: -1, requestId: 'r1' });
  await app.handleRfManagerAction();
  assert.equal(settings.get('rfManagerResult').ok, true);
  assert.deepEqual(calls, [['move', 'a', -1], ['device settings']]);
  assert.deepEqual(settings.get('rfCommands_mac'), ['b', 'a']);
  settings.set('rfManagerAction', { type: 'moveCommand', mac: 'mac', cmdName: 'a', offset: 0.5, requestId: 'r2' });
  await app.handleRfManagerAction();
  assert.equal(settings.get('rfManagerResult').ok, false);
  assert.match(settings.get('rfManagerResult').error, /non-zero offset/);
  assert.equal(calls.length, 2);
});

// DataStore with a mock filesystem.
let files;
const missing = () => Object.assign(new Error('Mock ENOENT'), { code: 'ENOENT' });
const fakeFs = { promises: {
  async readFile(file) { if (!files.has(file)) throw missing(); return files.get(file); },
  async writeFile(file, data) { files.set(file, data); },
  async rename(source, target) { files.set(target, files.get(source)); files.delete(source); },
  async unlink(file) { files.delete(file); },
} };
const originalLoad = Module._load;
let DataStore, RM3Mini, devices;
try {
  Module._load = function (request, ...args) {
    if (request === 'fs') return fakeFs;
    if (request.includes('BroadlinkUtils')) return class { debugLog() {} };
    if (request === 'homey') return { Device: class {}, Driver: class {} };
    return originalLoad.call(this, request, ...args);
  };
  DataStore = require('../lib/DataStore');
  RM3Mini = require('../drivers/RM3_mini/device');
  devices = ['RM3_mini', 'RM_pro', 'RM_plus', 'RM4_mini', 'RM4_pro'].map(name => [name, require(`../drivers/${name}/device`)]);
} finally { Module._load = originalLoad; }
async function store(...commandNames) {
  files = new Map([['/userdata/mock.json', JSON.stringify(commandNames.map((name, i) => ({ name, cmd: { 0: i + 1 } })))]]);
  const result = new DataStore('mock', {}); await result.readCommands(); return result;
}
const saved = () => JSON.parse(files.get('/userdata/mock.json')).map(command => command.name);

test('moveCommand reorders and persists without changing IDs, and rejects bad input', async () => {
  const commands = await store('a', 'b', 'c');
  const ids = Object.fromEntries(commands.dataArray.map(command => [command.name, command.id]));
  assert.equal(await commands.moveCommand('c', -1), true);
  assert.deepEqual(saved(), ['a', 'c', 'b']); assert.deepEqual(commands.getCommandNameList(), ['a', 'c', 'b']);
  assert.equal(await commands.moveCommand('a', -1), false);
  assert.equal(await commands.moveCommand('a', 10), true);
  assert.deepEqual(saved(), ['c', 'b', 'a']);
  for (const command of commands.dataArray) assert.equal(command.id, ids[command.name]);
  await assert.rejects(commands.moveCommand('missing', 1), /Command not found/);
  await assert.rejects(commands.moveCommand('a', 0), /Invalid move offset/);
  await assert.rejects(commands.moveCommand('a', 1.5), /Invalid move offset/);
  assert.deepEqual(saved(), ['c', 'b', 'a']);
});

function rm3(commandStore, settings, Device = RM3Mini) {
  const updates = [];
  const device = Object.assign(Object.create(Device.prototype), {
    dataStore: commandStore, _utils: { debugLog() {} }, error() {},
    getSettings: () => settings,
    setSettings: async value => { updates.push(value); Object.assign(settings, value); },
  });
  return { device, updates };
}

test('device settings fill the command fields in the chosen order and only the view refreshes', async () => {
  const commands = await store('b', 'C', 'a');
  const settings = { RcCmdPage: '0', RcCmd0: 'b', RcCmd1: 'C', RcCmd2: 'a', RcCmd3: '' };
  const { device, updates } = rm3(commands, settings);
  await device.fillRcCmdPage(0);
  assert.deepEqual([settings.RcCmd0, settings.RcCmd1, settings.RcCmd2, settings.RcCmd3], ['b', 'C', 'a', '']);

  const newSettings = { ...settings, RcCmdSort: 'az' };
  await device.onSettings({ oldSettings: { ...settings }, newSettings, changedKeys: ['RcCmdSort'] });
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual([settings.RcCmd0, settings.RcCmd1, settings.RcCmd2], ['a', 'b', 'C']);
  assert.deepEqual(commands.getCommandNameList(), ['b', 'C', 'a']);
  assert.equal('RcCmdSort' in updates.at(-1), false);

  settings.RcCmdSort = 'newest'; device._rcCmdSort = undefined;
  await device.fillRcCmdPage(0);
  assert.deepEqual([settings.RcCmd0, settings.RcCmd1, settings.RcCmd2], ['a', 'C', 'b']);
});

test('renaming in a sorted view still renames by the shown name', async () => {
  const commands = await store('b', 'a');
  const settings = { RcCmdPage: '0', RcCmdSort: 'az', RcCmd0: 'a', RcCmd1: 'b' };
  const { device } = rm3(commands, settings);
  device.homey = { __: key => key };
  await device.onSettings({ oldSettings: { ...settings }, newSettings: { ...settings, RcCmd0: 'alpha' }, changedKeys: ['RcCmd0'] });
  assert.deepEqual(commands.getCommandNameList(), ['b', 'alpha']);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual([settings.RcCmd0, settings.RcCmd1], ['alpha', 'b']);
});

const wait = () => new Promise(resolve => setTimeout(resolve, 5));
const slots = (settings, count) => Array.from({ length: count }, (_, i) => settings[`RcCmd${i}`]);
function pageSettings(extra = {}) {
  const settings = { RcCmdPage: '0' };
  for (let i = 0; i < 30; i++) settings[`RcCmd${i}`] = '';
  return Object.assign(settings, extra);
}

for (const [name, Device] of devices) {
  test(`${name} fills sorted pages, including page 2`, async () => {
    const commandNames = Array.from({ length: 33 }, (_, i) => `cmd${i + 1}`);
    const commands = await store(...commandNames);
    const settings = pageSettings({ RcCmdSort: 'za' });
    const { device } = rm3(commands, settings, Device);
    await device.fillRcCmdPage(0);
    assert.deepEqual(slots(settings, 3), ['cmd33', 'cmd32', 'cmd31']);
    await device.fillRcCmdPage(30);
    assert.deepEqual(slots(settings, 4), ['cmd3', 'cmd2', 'cmd1', '']);
    settings.RcCmdSort = 'az';
    await device.fillRcCmdPage(30);
    assert.deepEqual(slots(settings, 4), ['cmd31', 'cmd32', 'cmd33', '']);
    assert.deepEqual(commands.getCommandNameList(), commandNames);
  });

  test(`${name} keeps the previous display order when a save with an order change is rejected`, async () => {
    const commands = await store('b', 'a');
    const settings = pageSettings({ RcCmd0: 'b', RcCmd1: 'a' });
    const { device } = rm3(commands, settings, Device);
    device.homey = { __: key => key };
    const newSettings = { ...settings, RcCmdSort: 'az', RcCmd0: 'a' };
    await assert.rejects(device.onSettings({ oldSettings: { ...settings }, newSettings, changedKeys: ['RcCmdSort', 'RcCmd0'] }), /save_settings_exist/);
    assert.equal(device._rcCmdSort, undefined);
    await device.fillRcCmdPage(0);
    assert.deepEqual(slots(settings, 2), ['b', 'a']);
    assert.deepEqual(commands.getCommandNameList(), ['b', 'a']);

    await device.onSettings({ oldSettings: { ...settings }, newSettings: { ...settings, RcCmdSort: 'az', RcCmd0: 'beta' }, changedKeys: ['RcCmdSort', 'RcCmd0'] });
    await wait();
    assert.equal(device._rcCmdSort, 'az');
    assert.deepEqual(slots(settings, 2), ['a', 'beta']);
  });
}
