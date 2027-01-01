"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const { PROFILES, buildPacket } = require("../lib/KeepAlive");

const originalLoad = Module._load;
const devices = {};
try {
  Module._load = function (request, parent, isMain) {
    return request === "homey" ? { Device: class {} } : originalLoad.call(this, request, parent, isMain);
  };
  for (const id of ["RM3_mini", "RM4_mini", "RM4_pro", "RM_pro", "RM_plus", "Hysen"]) devices[id] = require(`../drivers/${id}/device`);
} finally {
  Module._load = originalLoad;
}
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(t, driver, keepAlive) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2027, 0, 3, 14, 5, 9) });
  const sent = [], logs = [], errors = [];
  const network = { error: null, closed: 0 };
  t.mock.method(dgram, "createSocket", () => Object.assign(new EventEmitter(), {
    close: () => network.closed++,
    send: (packet, port, address, done) => {
      if (packet[0x26] === 1) sent.push({ packet, port, address });
      done(network.error);
    },
  }));
  const settings = { ipAddress: "192.0.2.1", keepAlive };
  const device = Object.assign(new devices[driver](), {
    homey: { setTimeout, clearTimeout, __: key => key },
    getSettings: () => ({ ...settings }), getSetting: key => settings[key],
    getData: () => ({ mac: "102030405060", devtype: String(0x653a) }), getName: () => driver,
    log: message => logs.push(message), error: (...args) => errors.push(args),
    _utils: { debugLog() {}, hexToArr: value => Buffer.from(value || "", "hex"), arrToHex: value => Buffer.from(value).toString("hex") },
    initializeDeviceLockCapability: async () => {}, startLockChecks() {},
  });
  const BroadlinkDevice = require("../lib/BroadlinkDevice");
  const init = () => BroadlinkDevice.prototype.onInit.call(device);
  const tick = async ms => { t.mock.timers.tick(ms); await flush(); };
  const save = async value => {
    await device.onSettings({ oldSettings: { ...settings }, newSettings: { ...settings, keepAlive: value }, changedKeys: ["keepAlive"] });
    settings.keepAlive = value;
  };
  t.after(() => device.onUninit());
  return { device, settings, sent, logs, errors, network, init, tick, save };
}

test("RM4 packet matches the documented 56-byte layout", () => {
  const packet = buildPacket(PROFILES.rm4, 0x653a, new Date(Date.UTC(2027, 0, 3, 14, 5, 9)));
  const expected = Buffer.alloc(56);
  Buffer.from("5aa5aa555aa5aa55", "hex").copy(expected);
  Buffer.from("3a650100", "hex").copy(expected, 0x24);
  Buffer.from([0xeb, 0x07, 9, 5, 14, 0, 3, 1]).copy(expected, 0x30); // 2027, a Sunday
  let sum = 0xbeaf;
  for (const byte of expected) sum += byte;
  expected.writeUInt16LE(sum & 0xffff, 0x20);
  assert.deepEqual(packet, expected);
});

test("RM3 packet is 48 bytes with only command 1 set", () => {
  const expected = Buffer.alloc(48);
  expected[0x26] = 1;
  assert.deepEqual(buildPacket(PROFILES.rm3, 0x27c2), expected);
});

for (const [driver, size, interval] of [["RM3_mini", 48, 60000], ["RM4_mini", 56, 15000], ["RM4_pro", 56, 15000]]) {
  test(`${driver} is off for existing devices and the setting starts and stops one timer`, async t => {
    const { init, tick, save, sent, network } = setup(t, driver, undefined);
    await init();
    await tick(120000);
    assert.equal(sent.length, 0);
    await save(true);
    await tick(0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].packet.length, size);
    assert.deepEqual([sent[0].port, sent[0].address], [80, "192.0.2.1"]);
    await tick(interval - 1);
    assert.equal(sent.length, 1);
    await tick(1);
    assert.equal(sent.length, 2);
    assert.equal(network.closed, 2);
    await save(false);
    await tick(interval * 3);
    assert.equal(sent.length, 2);
  });
}

test("repeated initialization keeps one timer, uses a new address, and removal stops it", async t => {
  const { device, init, tick, settings, sent } = setup(t, "RM4_mini", true);
  await init();
  await init();
  await tick(0);
  assert.equal(sent.length, 1);
  settings.ipAddress = "192.0.2.2";
  await tick(15000);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].address, "192.0.2.2");
  await device.onUninit();
  await tick(60000);
  assert.equal(sent.length, 2);
});

test("a send failure is logged once, retried and its recovery logged", async t => {
  const { init, tick, network, errors, logs, sent } = setup(t, "RM4_pro", true);
  network.error = new Error("ENETUNREACH");
  await init();
  await tick(0);
  await tick(15000);
  assert.equal(sent.length, 2);
  assert.equal(errors.length, 1);
  assert.equal(errors[0][1], network.error);
  network.error = null;
  await tick(15000);
  assert.ok(logs.includes("Keep-alive sending recovered"));
});

test("a rejected save does not start keep-alive", async t => {
  const { device, init, tick, settings, sent } = setup(t, "RM4_mini", false);
  await init();
  await assert.rejects(device.onSettings({
    oldSettings: settings, newSettings: { ...settings, keepAlive: true, RcCmd0: "TV" }, changedKeys: ["RcCmd0", "keepAlive"],
  }));
  await tick(60000);
  assert.equal(sent.length, 0);
});

test("only the three requested drivers offer the setting, off by default; Hysen can never send it", async t => {
  const offered = require("../app.json").drivers.filter(driver => JSON.stringify(driver.settings || []).includes('"keepAlive"'));
  assert.deepEqual(offered.map(driver => driver.id).sort(), ["RM3_mini", "RM4_mini", "RM4_pro"]);
  for (const driver of offered) {
    const setting = driver.settings.flatMap(group => group.children || []).find(({ id }) => id === "keepAlive");
    assert.equal(setting.value, false);
    assert.ok(setting.hint.en && setting.hint.nl);
  }
  const { init, tick, sent } = setup(t, "Hysen", true);
  await init();
  await tick(60000);
  assert.equal(sent.length, 0);
});
