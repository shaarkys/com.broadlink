"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const DataStore = require("../lib/DataStore");
const BroadlinkUtils = require("../lib/BroadlinkUtils");

const originalLoad = Module._load;
let Device;
try {
  Module._load = function (name, ...args) {
    if (name === "homey") return { Device: class { async setWarning() {} } };
    return originalLoad.call(this, name, ...args);
  };
  Device = require("../drivers/RM4_pro/device");
} finally { Module._load = originalLoad; }

const flush = () => new Promise(resolve => setImmediate(resolve));
const send = (device, id = "a") => device.executeCommand({ variable: { id } });

async function setup(t, hts2Polling, devtype = 0x520b) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  const sockets = [], writes = [], triggers = [], logs = [], listeners = [];
  const settings = { ipAddress: "192.0.2.1", key: "11".repeat(16), id: "22".repeat(4), hts2Polling };
  const homey = {
    __: key => key, setTimeout, clearTimeout,
    drivers: { getDriver: () => ({ ready: fn => fn() }) },
  };
  t.mock.method(BroadlinkUtils.prototype, "debugLog", () => {});
  t.mock.method(DataStore.prototype, "readCommands", async function () {
    this.dataArray = ["a", "b"].map((id, i) => ({ id, name: "TV " + id, cmd: Uint8Array.of(0x26, 0, 1, 0, i) }));
  });
  t.mock.method(DataStore.prototype, "deleteAllCommands", async () => assert.fail("restart must preserve commands"));
  t.mock.method(dgram, "createSocket", () => {
    const socket = new EventEmitter();
    socket.closed = 0;
    socket.close = () => socket.closed++;
    socket.send = bytes => { socket.command = bytes[0x26]; };
    socket.reply = (data = Buffer.alloc(72)) => socket.emit("message", data, { address: settings.ipAddress, port: 80, size: data.length });
    sockets.push(socket);
    return socket;
  });
  const device = Object.assign(new Device(), {
    homey, getName: () => "RM4", getClass: () => "sensor",
    getData: () => ({ mac: "102030405060", devtype: String(devtype) }),
    getSettings: () => ({ ...settings }), getSetting: key => settings[key],
    setSettings: async changes => Object.assign(settings, changes),
    hasCapability: () => true,
    registerCapabilityListener: id => listeners.push(id),
    setCapabilityValue: async (id, value) => writes.push([id, value]),
    log: message => logs.push(message), error: message => logs.push(message),
    driver: {
      rm4_pro_specific_cmd_trigger: { trigger: async (_, tokens, state) => triggers.push(state) },
      rm4_pro_any_cmd_trigger: { trigger: async (_, tokens) => triggers.push(tokens) },
    },
  });
  async function init() {
    await device.onInit();
    device._communicate.decrypt = () => Buffer.from([0, 0, 0, 0, 0, 0, 20, 50, 42, 0]);
  }
  await init();
  t.after(() => device.onUninit());
  const tick = async ms => { t.mock.timers.tick(ms); await flush(); };
  const toggle = async value => {
    await device.onSettings({ oldSettings: settings, newSettings: { ...settings, hts2Polling: value }, changedKeys: ["hts2Polling"] });
    settings.hts2Polling = value;
  };
  const local = () => sockets.filter(s => s.command !== 6);
  const lock = () => sockets.filter(s => s.command === 6);
  const climate = () => writes.filter(([key]) => key.startsWith("measure_"));
  return { device, init, local, lock, writes, climate, triggers, tick, toggle, settings, logs, listeners };
}

test("active HTS2 read precedes FIFO sends, other polls skip busy periods and Device Lock has its own socket", async t => {
  const { device, local, lock, tick, climate, writes, triggers } = await setup(t);
  await tick(0);
  assert.equal(lock().length, 1);
  assert.equal(local().length, 1);
  const a = send(device), b = send(device, "b");
  await device.pollTempHumidity();
  assert.equal(local().length, 1);
  const discovery = Buffer.alloc(128);
  discovery.writeUInt16LE(0x520b, 0x34);
  Buffer.from("605040302010", "hex").copy(discovery, 0x3a);
  lock()[0].reply(discovery);
  await flush();
  assert.deepEqual(writes.at(-1), ["device_lock_state", "unlocked"]);
  await tick(3000);
  assert.equal(local().length, 2);
  assert.equal(local()[0].closed, 1);
  assert.deepEqual(climate(), []);
  await device.pollTempHumidity();
  local()[1].reply();
  await a;
  await flush();
  assert.equal(local().length, 3);
  assert.equal(local()[1].closed, 1);
  local()[2].reply();
  await b;
  assert.deepEqual(triggers, [
    { variable: "TV a", id: "a" }, { CommandSent: "TV a" },
    { variable: "TV b", id: "b" }, { CommandSent: "TV b" },
  ]);
  assert.equal(device._communicate._requests.size, 0);
});

test("dropped acknowledgements suppress queued sends, bound exponential backoff and recover without replay", async t => {
  const { device, tick, local, lock, triggers, logs } = await setup(t, false);
  await tick(0);
  for (const delay of [5, 10, 20, 40, 60, 60]) {
    const count = local().length;
    const failure = assert.rejects(send(device), /sending timeout/);
    const queued = assert.rejects(send(device, "b"), /unavailable/);
    await flush();
    await tick(5000);
    await Promise.all([failure, queued]);
    await tick(delay * 1000 - 1);
    await assert.rejects(send(device), /unavailable/);
    assert.equal(local().length, count + 1);
    assert.equal(local().at(-1).closed, 1);
    await tick(1);
  }
  assert.ok(lock().length > 1);
  assert.deepEqual(triggers, []);
  const recovered = send(device);
  await flush();
  local().at(-1).reply();
  await recovered;
  assert.equal(triggers.length, 2);
  assert.ok(logs.some(message => message.includes("communication restored")));
  const next = assert.rejects(send(device), /sending timeout/);
  await flush();
  await tick(5000);
  await next;
  await assert.rejects(send(device), /5 s/);
});

test("queue refuses overload, drops expired work and distinguishes a signed -1 device reply from a timeout", async t => {
  const { device, local, triggers, tick } = await setup(t, false);
  const pending = Array.from({ length: 8 }, () => send(device));
  await assert.rejects(send(device), /queue full/);
  await flush();
  assert.equal(local().length, 1);
  await tick(4200);
  const rejected = Buffer.alloc(56);
  rejected.writeUInt16LE(0xffff, 0x22);
  local()[0].reply(rejected);
  await assert.rejects(pending[0], /Broadlink error -1/);
  await flush();
  assert.equal(local().length, 2);
  await tick(4000);
  const expired = pending.slice(2).map(p => assert.rejects(p, /expired/));
  local()[1].reply();
  await pending[1];
  await Promise.all(expired);
  assert.equal(local().length, 2);
  assert.equal(triggers.length, 2);
});

test("learning and local requests exclude one another while discovery continues", async t => {
  const { device, tick, local, lock } = await setup(t);
  const first = send(device);
  await assert.rejects(device.onCapabilityLearnIR(true), /busy/);
  await assert.rejects(device.startRfLearning(), /busy/);
  await tick(0);
  assert.equal(local().length, 1);
  local()[0].reply();
  await first;
  await device.onCapabilityLearnIR(true);
  await assert.rejects(send(device), /learning/);
  await tick(300);
  await device.pollTempHumidity();
  await assert.rejects(send(device), /learning/);
  assert.equal(local().length, 2);
  assert.equal(lock().length, 1);
  await device.onCapabilityLearnIR(false);
  await flush();
  assert.equal(local()[1].closed, 1);
  const next = send(device);
  await flush();
  local()[2].reply();
  await next;
});

test("disabling HTS2 persists across restart and never suppresses Device Lock", async t => {
  const { device, init, local, lock, tick, toggle } = await setup(t);
  await toggle(false);
  await device.onUninit();
  await init();
  await tick(0);
  await tick(5000);
  await tick(60000);
  assert.equal(lock().length, 2);
  assert.equal(local().length, 0);
  await toggle(true);
  await tick(0);
  assert.equal(local().length, 1);
});

test("HTS2 switch handles old settings, in-flight disable, zero readings, capped retry and recovery", async t => {
  const { device, local, tick, toggle, climate, lock } = await setup(t);
  await tick(0);
  await toggle(false);
  local()[0].reply();
  await flush();
  await tick(120000);
  assert.equal(local().length, 1);
  assert.deepEqual(climate(), []);
  assert.ok(lock().length >= 1);
  await toggle(true);
  await tick(0);
  const decode = device._communicate.decrypt;
  device._communicate.decrypt = () => Buffer.alloc(16);
  for (const seconds of [120, 240, 480, 900, 900]) {
    const count = local().length;
    local().at(-1).reply();
    await flush();
    await tick(seconds * 1000 - 1);
    assert.equal(local().length, count);
    await tick(1);
    assert.equal(local().length, count + 1);
    assert.deepEqual(climate(), []);
  }
  device._communicate.decrypt = decode;
  local().at(-1).reply();
  await flush();
  assert.deepEqual(climate(), [
    ["measure_temperature", 20.5], ["measure_humidity", 42],
    ["measure_temperature_rm4", 20.5], ["measure_humidity_rm4", 42],
  ]);
  const count = local().length;
  await tick(60000);
  assert.equal(local().length, count + 1);
});

test("legacy RM Max under RM4 Pro bounds sends and RF cancellation to one five-second attempt each", async t => {
  const { device, tick, local, triggers } = await setup(t, true, 0xaf8b);
  await tick(0);
  assert.equal(local().length, 0);
  const failure = assert.rejects(send(device), /sending timeout/);
  await flush();
  await tick(5000);
  assert.equal(local()[0].closed, 1);
  await failure;
  const stop = device.onCapabilityLearnRF(false);
  await flush();
  await tick(5000);
  assert.equal(local()[1].closed, 1);
  await stop;
  await tick(60000);
  assert.equal(local().length, 2);
  assert.deepEqual(triggers, []);
});

test("rejected connection changes cannot partially save command edits or the HTS2 switch", async t => {
  const { device, settings, tick, local } = await setup(t, false);
  const edits = [];
  device.dataStore.renameCommand = async () => { edits.push("rename"); return true; };
  device.dataStore.deleteCommand = async () => { edits.push("delete"); return true; };
  const save = (name, connection) => device.onSettings({
    oldSettings: { ...settings, RcCmd0: "TV a" },
    newSettings: { ...settings, RcCmd0: name, ipAddress: "192.0.2.2", Authenticate: true, hts2Polling: true },
    changedKeys: ["RcCmd0", "hts2Polling", connection],
  });
  await device.onCapabilityLearnIR(true);
  await assert.rejects(save("renamed", "ipAddress"), /learning/);
  await device.onCapabilityLearnIR(false);
  const burst = Promise.allSettled(Array.from({ length: 8 }, () => send(device)));
  await assert.rejects(save("", "Authenticate"), /queue full/);
  await tick(0);
  assert.deepEqual(edits, []);
  assert.equal(device._climate, null);
  assert.equal(device._communicate.ipAddress, settings.ipAddress);
  assert.equal(local().length, 1);
  await device.onUninit();
  await burst;
});

test("SDK shutdown during manual authentication cannot reject an already committed command edit", async t => {
  const { device, settings, local, tick } = await setup(t, false);
  const edits = [], lateSettings = [];
  device.dataStore.deleteCommand = async name => { edits.push(name); };
  device.setSettings = async update => lateSettings.push(update);
  const save = device.onSettings({
    oldSettings: { ...settings, RcCmd0: "TV a" },
    newSettings: { ...settings, RcCmd0: "", Authenticate: true },
    changedKeys: ["RcCmd0", "Authenticate"],
  });
  await flush();
  assert.equal(local()[0].command, 0x65);
  assert.deepEqual(edits, ["TV a"]);
  const completed = assert.doesNotReject(save);
  await device.onUninit();
  await completed;
  await tick(60000);
  assert.equal(local()[0].closed, 1);
  assert.deepEqual(lateSettings, []);
});

test("reinit during a combined save uses the accepted address and HTS2 switch before Homey reflects them", async t => {
  const { device, init, local, tick, settings } = await setup(t, true);
  const submitted = { ...settings, ipAddress: "192.0.2.2", hts2Polling: false, Authenticate: true };
  const save = device.onSettings({
    oldSettings: settings, newSettings: submitted, changedKeys: ["ipAddress", "hts2Polling", "Authenticate"],
  });
  await flush();
  assert.equal(local()[0].command, 0x65);
  await Promise.all([save, init()]);
  assert.equal(local()[0].closed, 1);
  assert.equal(device._communicate.ipAddress, submitted.ipAddress);
  assert.equal(device._climate, null);
  Object.assign(settings, submitted);
  await tick(0);
  await tick(100);
  assert.equal(settings.Authenticate, false);
  await tick(60000);
  assert.equal(local().length, 1);
});

test("manual authentication waits for IR and a timeout preserves the paired session", async t => {
  const { device, settings, local, tick } = await setup(t, false);
  const first = send(device);
  const { key, id } = device._communicate;
  const auth = device.onSettings({ oldSettings: settings, newSettings: { ...settings, Authenticate: true }, changedKeys: ["Authenticate"] });
  await flush();
  assert.deepEqual(local().map(s => s.command), [0x6a]);
  assert.equal(device._communicate.key, key);
  local()[0].reply();
  await first;
  await flush();
  assert.equal(local()[1].command, 0x65);
  await tick(5000);
  await auth;
  assert.equal(device._communicate.key, key);
  assert.equal(device._communicate.id, id);
  const next = send(device);
  await flush();
  local()[2].reply();
  await next;
});

test("reinit and SDK uninit cancel active and queued requests, timers and late writes without deleting commands", async t => {
  const { device, init, tick, local, lock, listeners, triggers, climate } = await setup(t);
  await tick(0);
  const blocked = assert.rejects(send(device), { code: "BROADLINK_CANCELLED" });
  await init();
  await blocked;
  local()[0].reply();
  assert.equal(local()[0].closed, 1);
  assert.equal(lock()[0].closed, 1);
  await tick(0);
  assert.equal(local().length, 2);
  assert.equal(lock().length, 2);
  assert.deepEqual(listeners, ["learnIRcmd", "learnRFcmd"]);
  local()[1].reply();
  await flush();
  assert.equal(climate().length, 4);
  const pending = [send(device), send(device)].map(p => assert.rejects(p, { code: "BROADLINK_CANCELLED" }));
  await flush();
  await device.onUninit();
  await Promise.all(pending);
  local()[2].reply();
  await tick(1000000);
  assert.equal(local().length, 3);
  assert.equal(lock().length, 2);
  assert.ok([...local(), ...lock()].every(s => s.closed === 1));
  assert.deepEqual(triggers, []);
  assert.equal(climate().length, 4);
  assert.deepEqual(device.dataStore.dataArray.map(c => c.id), ["a", "b"]);
});
