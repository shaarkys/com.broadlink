/**
 * Driver for Broadlink devices
 *
 * Copyright 2018-2019, R Wensveen
 *
 * This file is part of com.broadlink
 * com.broadlink is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 * com.broadlink is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 * You should have received a copy of the GNU General Public License
 * along with com.broadlink.  If not, see <http://www.gnu.org/licenses/>.
 */

"use strict";

const BroadlinkDevice = require("../../lib/BroadlinkDevice");
const DataStore = require("./../../lib/DataStore.js");
const { RC_CMD_VIEW_KEYS, sortCommandNames } = require("../../lib/CommandOrder");

const POLL_INTERVAL = 60000;
const MAX_POLL_INTERVAL = 15 * POLL_INTERVAL;
const MAX_PENDING = 8;
const MAX_QUEUE_WAIT = 8000;

// Only local device traffic uses this queue. Discovery has its own probe and lifecycle.
async function runLocal(device, kind, operation) {
  const generation = device._localGeneration;
  const communication = device._communicate;
  const queue = device._rmQueue ||= { pending: 0, backoff: 0, retryAt: 0 };
  const submitted = Date.now();
  const check = () => {
    device._assertLocalOperation?.(generation, communication);
    if (kind !== "stop" && (device.learn || device.learnTimeout)) throw new Error("RM4 Pro is learning a command");
    if (kind === "send" && Date.now() < queue.retryAt) {
      throw new Error(`RM4 Pro unavailable after a communication failure. Retry in ${Math.ceil((queue.retryAt - Date.now()) / 1000)} s`);
    }
  };
  check();
  if (queue.pending >= MAX_PENDING) throw new Error("RM4 Pro command queue full");
  queue.pending++;
  const task = (queue.tail || Promise.resolve()).then(async () => {
    check();
    if (kind === "send" && Date.now() - submitted >= MAX_QUEUE_WAIT) throw new Error("RM4 Pro queued command expired");
    try {
      const result = await operation(communication);
      // Settings may have committed to the datastore before shutdown interrupted authentication.
      if (kind !== "settings") device._assertLocalOperation?.(generation, communication);
      if (kind === "send" && queue.backoff) {
        queue.retryAt = queue.backoff = 0;
        device.log("RM4 Pro local command communication restored");
      }
      return result;
    } catch (error) {
      if (kind === "send" && error.transportFailure && queue === device._rmQueue) {
        queue.backoff = Math.min(60000, queue.backoff * 2 || 5000);
        queue.retryAt = Date.now() + queue.backoff;
        device.log(`RM4 Pro local send failed. Pausing commands for ${queue.backoff / 1000} s (${error.message})`);
      }
      throw error;
    }
  }).finally(() => { queue.pending--; });
  queue.tail = task.catch(() => {}); // The caller receives the rejection, the next operation can proceed.
  return task;
}

class RM4ProDevice extends BroadlinkDevice {
  get keepAliveProfile() { return "rm4"; }

  /**
   * Store the given name at the first available place in settings.
   * i.e. look for an entry 'RcCmd.' (where . is integer >= 0)
   */
  async storeCmdSetting(cmdname) {
    let settings = this.getSettings();

    var idx = 0;
    let settingName = "RcCmd" + idx;
    while (settingName in settings) {
      //this._utils.debugLog(this,  settingName );
      if (settings[settingName].length == 0) {
        //this._utils.debugLog(this, this.getName()+' - storeCmdSettings - setting = '+settingName+', name = ' + cmdname );
        let s = {
          [settingName]: cmdname,
        };
        await this.setSettings(s);
        break;
      }
      idx++;
      settingName = "RcCmd" + idx;
    }
  }

  /**
   * During device initialisation, make sure the commands
   * in the datastore are identical to the device settings.
   */
  async fillRcCmdPage(offset, settingsSnapshot) {
    try {
      const settings = settingsSnapshot || this.getSettings();
      const backup = JSON.stringify(
        this.dataStore.dataArray.map((item) => ({
          id: item.id,
          name: item.name,
          cmd: Array.from(item.cmd),
          ...(item.previousNames ? { previousNames: item.previousNames } : {}),
        }))
      );
      let pageLabel = "Active: 1-30";
      if (offset >= 60) pageLabel = "Active: 61-90";
      else if (offset >= 30) pageLabel = "Active: 31-60";

      const updates = { RcCmdPage: String(offset), RcCmdOffset: offset, RcCmdBackup: backup, RcCmdRestore: "", RcCmdPageInfo: pageLabel };
      // Display order only; the onSettings value is used because Homey commits it after onSettings returns.
      const names = sortCommandNames(this.dataStore.getCommandNameList(), this._rcCmdSort || settings.RcCmdSort);
      let idx = 0;
      let settingName = "RcCmd" + idx;
      while (settingName in settings) {
        updates[settingName] = names[offset + idx] || "";
        idx++;
        settingName = "RcCmd" + idx;
      }
      await this.setSettings(updates);
      this._utils.debugLog(null, `**> RcCmd page applied (offset=${offset})`);
    } catch (err) {
      this._utils.debugLog(null, "**> Error updating RcCmd page:", err);
    }
  }

  async updateSettings() {
    const settings = this.getSettings();
    const offset = parseInt(settings.RcCmdPage || settings.RcCmdOffset || 0, 10) || 0;
    await this.fillRcCmdPage(offset, settings);
  }

  getCurrentOffset() {
    const settings = this.getSettings();
    return parseInt(settings.RcCmdPage || settings.RcCmdOffset || 0, 10) || 0;
  }

  /**
   * Sends the given command to the device and triggers the flows
   *
   * @param  args['variable'] = Flow command { id, name }; older Flow cards hold only the name
   */
  async executeCommand(args) {
    const generation = this._localGeneration;
    const communication = this._communicate;
    try {
      this._assertLocalOperation(generation, communication);
      const cmd = await runLocal(this, "send", async transport => {
        // Resolve at dispatch so that queued commands also respect renames and deletions.
        const command = this.dataStore.requireFlowCommand(args.variable);
        await transport.send_IR_RF_data_rm4pro(command.cmd);
        return command;
      });
      this._assertLocalOperation(generation, communication);

      let drv = this.driver;
      // RC_specific_sent: user entered command name
      await Promise.resolve().then(() => { this._assertLocalOperation(generation, communication); return drv.rm4_pro_specific_cmd_trigger.trigger(this, {}, { variable: cmd.name, id: cmd.id }); }).catch(error => this.error("Command sent Flow failed", error));

      // RC_sent_any: set token
      await Promise.resolve().then(() => { this._assertLocalOperation(generation, communication); return drv.rm4_pro_any_cmd_trigger.trigger(this, { CommandSent: cmd.name }, {}); }).catch(error => this.error("Command sent Flow failed", error));
    } catch (e) {
      this._utils.debugLog(this, `Error during command execution: ${e}`);
      throw e;
    }

    return Promise.resolve(true);
  }

  /**
   * Get a list of all command-names
   *
   * @return  the command-name list
   */
  onAutoComplete() {
    return this.dataStore.getFlowAutocompleteList();
  }

  /**
   *
   */
  check_condition_specific_cmd_sent(args, state) {
    return Promise.resolve(this.dataStore.matchesFlowCommand(args.variable, state));
  }

  _stopRmTimers() {
    clearTimeout(this._commandPageTimer);
    this._commandPageTimer = null;
    if (this._authResetTimer != null) this.homey.clearTimeout(this._authResetTimer);
    this._authResetTimer = null;
    this._stopClimatePolling();
  }

  async onInit() {
    const pendingSettings = Array.from(this._pendingConnectionSettings || []);
    this._stopRmTimers();
    this._rmQueue = null;
    if (await super.onInit() === false || this._localStopped) return false;
    const generation = this._localGeneration;
    const communication = this._communicate;
    const isActive = () => !this._localStopped && generation === this._localGeneration && communication === this._communicate;
    // Homey may still expose the previous settings when reinit interrupts manual authentication.
    // Only the replacement instance applies accepted changes. Rejected saves have no effect.
    let hts2Polling;
    let resetAuthentication = this.getSetting("Authenticate");
    if (pendingSettings.length) {
      const results = await Promise.allSettled(pendingSettings);
      if (!isActive()) return false;
      for (const result of results) {
        if (result.status !== "fulfilled") continue;
        const changes = result.value;
        if ("ipAddress" in changes) communication.setIPaddress(changes.ipAddress);
        if ("hts2Polling" in changes) hts2Polling = changes.hts2Polling;
        if ("keepAlive" in changes) this.configureKeepAlive(changes.keepAlive);
        if ("Authenticate" in changes) resetAuthentication = changes.Authenticate;
      }
    }
    this._utils.debugLog(this, "RM4 Pro Device onInit called");
    if (this.homey?.app && typeof this.homey.app.registerRfDevice === "function") {
      this.homey.app.registerRfDevice(this);
    }
    // Ensure the learnIRcmd capability exists and set its initial value
    if (!this.hasCapability("learnRFcmd")) {
      await this.addCapability("learnRFcmd");
      if (!isActive()) return false;
    }

    // Ensure the learnIRcmd capability exists and set its initial value
    if (!this.hasCapability("learnIRcmd")) {
      await this.addCapability("learnIRcmd");
      if (!isActive()) return false;
    }
    this.setCapabilityValue("learnIRcmd", false).catch(this.error);

    // Ensure the learningState capability exists and set its initial value
    if (!this.hasCapability("learningState")) {
      await this.addCapability("learningState");
      if (!isActive()) return false;
    }

    // Ensure the learningStateRF capability exists and set its initial value
    if (!this.hasCapability("learningStateRF")) {
      await this.addCapability("learningStateRF");
      if (!isActive()) return false;
    }

    // Ensure the humidity_rm4 capability exists and set its initial value
    if (!this.hasCapability("measure_humidity_rm4")) {
      await this.addCapability("measure_humidity_rm4");
      if (!isActive()) return false;
    }

    // Ensure the temperature_rm4 capability exists and set its initial value
    if (!this.hasCapability("measure_temperature_rm4")) {
      await this.addCapability("measure_temperature_rm4");
      if (!isActive()) return false;
    }

    await this.migrateClimateCapabilities();
    if (!isActive()) return false;

    // reset the state just in case of new init while app starting

    await this.setCapabilityValue("learnIRcmd", false).catch(this.error);
    if (!isActive()) return false;
    await this.setCapabilityValue("learningState", false).catch(this.error);
    if (!isActive()) return false;
    await this.setCapabilityValue("learnRFcmd", false).catch(this.error);
    if (!isActive()) return false;
    await this.setCapabilityValue("learningStateRF", false).catch(this.error);
    if (!isActive()) return false;

    if (!this._learningListenersRegistered) {
      this.registerCapabilityListener("learnIRcmd", this.onCapabilityLearnIR.bind(this));
      this.registerCapabilityListener("learnRFcmd", this.onCapabilityLearnRF.bind(this));
      this._learningListenersRegistered = true;
    }

    try {
      this.dataStore = new DataStore(this.getData().mac, this.homey);
      await this.dataStore.readCommands();
      if (!isActive()) return false;

      await this.updateSettings();
      if (!isActive()) return false;

    } catch (err) {
      if (!isActive()) return false;
      if (err instanceof SyntaxError && err.message.includes("Unexpected token")) {
        this._utils.debugLog(this, `Device.onInit Error: ${err.message}`);
        await this.dataStore.deleteAllCommands();
        if (!isActive()) return false;
        this._utils.debugLog(this, "Corrupted JSON detected and deleted.");

        await this.updateSettings(); // Refresh after removing invalid stored commands
        if (!isActive()) return false;
      } else {
        this._utils.debugLog(this, `Device.onInit Error: ${err.message}`);
        throw err; // Re-throw if it's not the specific error we're handling
      }
    }

    this.homey.drivers.getDriver("RM4_pro").ready(() => {
      if (!isActive()) return;
      this._utils.debugLog(this, "RM4ProDevice: onInit: driver ready");
      // if the driver has a CheckInterval, set it. otherwise ignore it.
      let ci = this.getSetting("CheckInterval");
      if (ci) {
        this._utils.debugLog(this, "RM4ProDevice: onInit: start_check_interval");
        this.start_check_interval(ci);
      }
    });

    if (!this.getSetting("key")) {
      this._utils.debugLog(this, `>> Key not known, launching autentification during OnInit <<`);
      try {
        await runLocal(this, "auth", () => this.authenticateDevice());
      } catch (error) {
        if (!isActive()) return false;
        throw error;
      }
      if (!isActive()) return false;
    }
    this._configureClimatePolling(hts2Polling ?? this.getSetting("hts2Polling"));
    // Clear an interrupted one-shot request after Homey commits the save. Never replay it.
    if (resetAuthentication) {
      this._authResetTimer = this.homey.setTimeout(() => {
        this._authResetTimer = null;
        if (isActive()) this.setSettings({ Authenticate: false }).catch(this.error);
      }, 100);
    }
  }

  onAdded() {
    return runLocal(this, "auth", () => super.onAdded());
  }

  authenticateDevice() {
    return super.authenticateDevice({ singleAttempt: true, timeout: 5, logPayload: false });
  }

  onUninit() {
    this._stopRmTimers();
    const queue = this._rmQueue;
    this._rmQueue = null;
    super.onUninit();
    return queue?.tail;
  }

  async migrateClimateCapabilities() {
    const climateCapabilities = ["measure_humidity", "measure_temperature"];
    const missingCapabilities = climateCapabilities.filter((capability) => !this.hasCapability(capability));
    const classNeedsMigration = this.getClass() !== "sensor";

    if (missingCapabilities.length === 0 && !classNeedsMigration) {
      return;
    }

    this._utils.debugLog(this, "RM4ProDevice: migrating device to Homey Climate");

    try {
      for (const capability of missingCapabilities) {
        await this.addCapability(capability);
      }

      if (classNeedsMigration) {
        await this.setClass("sensor");
      }

      this._utils.debugLog(this, "RM4ProDevice: Homey Climate migration completed");
    } catch (err) {
      this._utils.debugLog(this, `RM4ProDevice: Homey Climate migration failed: ${err.message}`);
      this.error("RM4ProDevice: Homey Climate migration failed", err);
    }
  }

  /**
   * This method will be called when the learn state needs to be changed.
   * @param onoff
   */
  async onCapabilityLearnIR(onoff) {
    if (this.learnTimeout) clearTimeout(this.learnTimeout);
    if (!onoff) {
      this._stopLocalLearning();
      const session = this._learningSession();
      await this.setCapabilityValue("learnIRcmd", false);
      session.assert();
      await this.setCapabilityValue("learningState", false);
      return true;
    }
    if (this.learn || this._localStopped) return false;
    if (this._rmQueue?.pending) throw new Error("RM4 Pro is busy. Try learning again shortly.");
    this._stopLocalLearning();
    const session = this._learningSession();
    this.learnTimeout = setTimeout(() => {
      this.learnTimeout = null;
      this._trackLocalLearning((async () => {
        try {
          session.assert();
          this.learn = true;
          await this.setCapabilityValue("learningState", true);
          session.assert();
          await session.communication.enter_learning_red();
          session.assert();
          const data = await session.communication.check_IR_data_red();
          session.assert();
          if (!data) throw new Error("IR learning timed out, no data received");
          const cmdname = this.getNextCmdName();
          const added = await this.dataStore.addCommand(cmdname, data);
          session.assert();
          if (!added) throw new Error("Learned command could not be saved");
          await this.storeCmdSetting(cmdname);
          session.assert();
          await this.fillRcCmdPage(this.getCurrentOffset());
          session.assert();
          await this._localLearningWarning(`Stored command: ${cmdname}`, session);
        } catch (error) {
          try { session.assert(); } catch (_) { return; }
          this._utils.debugLog(this, `IR learning failed: ${error}`);
          await this._localLearningWarning(`IR learning failed: ${error.message || error}`, session);
        } finally {
          try {
            session.assert();
            this.learn = false;
            await this.setCapabilityValue("learnIRcmd", false).catch(error => this.error("IR learning UI reset failed", error));
            session.assert();
            await this.setCapabilityValue("learningState", false).catch(error => this.error("IR learning UI reset failed", error));
          } catch (_) { /* A cancelled session cannot mutate the replacement session. */ }
        }
      })());
    }, 300);
  }

  getNextCmdName() {
    const names = this.dataStore.getCommandNameList();
    let idx = 1;
    while (names.includes(`cmd${idx}`)) {
      idx++;
    }
    return `cmd${idx}`;
  }

  /**
   * Called when the device settings are changed by the user
   * (so NOT called on programmatically changing settings)
   *
   *  @param oldSettingsObj   contains the previous settings object
   *  @param newSettingsObj   contains the new settings object
   *  @param changedKeysArr   contains an array of keys that have been changed
   *  @return {Promise<void>}
   */
  async onSettings(event) {
    const changes = {};
    for (const key of ["ipAddress", "hts2Polling", "keepAlive", "Authenticate"]) {
      if (event.changedKeys.includes(key)) changes[key] = event.newSettings[key];
    }
    if (!Object.keys(changes).length) return this._saveSettings(event);
    this._pendingConnectionSettings ||= new Set();
    const save = this._saveSettings(event).then(() => changes);
    this._pendingConnectionSettings.add(save);
    try {
      await save;
    } finally {
      this._pendingConnectionSettings.delete(save);
    }
  }

  async _saveSettings(event) {
    // A rejected save is not committed by Homey, so the display order it set must not stay in effect.
    const previousSort = this._rcCmdSort;
    const generation = this._localGeneration;
    const changeAddress = event.changedKeys.includes("ipAddress");
    const authenticate = event.changedKeys.includes("Authenticate") && event.newSettings.Authenticate;
    try {
      // Reserve one slot before any command edits. A busy device must reject the entire save.
      const refresh = changeAddress || authenticate
        ? await runLocal(this, "settings", async transport => {
          const saved = await this._applySettings(event);
          // Once command edits are durable, cancellation only skips the remaining network/UI work.
          if (this._localStopped || generation !== this._localGeneration) return saved;
          if (changeAddress) {
            transport.setIPaddress(event.newSettings.ipAddress);
            this._rmQueue.retryAt = this._rmQueue.backoff = 0;
          }
          if (authenticate) await this._reauthenticate(transport, event.newSettings.ipAddress, generation);
          return saved;
        })
        : await this._applySettings(event);
      if (this._localStopped || generation !== this._localGeneration) return;
      if (event.changedKeys.includes("hts2Polling")) this._configureClimatePolling(event.newSettings.hts2Polling);
      if (event.changedKeys.includes("keepAlive")) this.configureKeepAlive(event.newSettings.keepAlive);
      if (refresh) {
        clearTimeout(this._commandPageTimer);
        this._commandPageTimer = setTimeout(() => {
          this._commandPageTimer = null;
          if (this._localStopped || generation !== this._localGeneration) return;
          this.fillRcCmdPage(refresh.offset).catch(this.error);
        }, refresh.delay);
      }
    } catch (error) {
      this._rcCmdSort = previousSort;
      throw error;
    }
  }

  async _reauthenticate(transport, ipAddress, generation) {
    const data = this.getData();
    const { id, key } = transport;
    transport.configure({
      ipAddress,
      mac: this._utils.hexToArr(data.mac),
      count: Math.floor(Math.random() * 0xffff),
      homey: this.homey,
      deviceType: Number(data.devtype),
    });
    const authenticated = await this.authenticateDevice();
    if (this._localStopped || generation !== this._localGeneration) return;
    if (authenticated === false) {
      // A temporary outage must not replace a usable session with factory defaults.
      transport.id = id;
      transport.key = key;
    }
    process.nextTick(() => {
      if (!this._localStopped && generation === this._localGeneration) {
        this.setSettings({ Authenticate: false }).catch(this.error);
      }
    });
  }

  async _applySettings({ oldSettings, newSettings, changedKeys }) {
    this._utils.debugLog(this, "Settings changed:", changedKeys);

    // Restore from raw JSON
    if (changedKeys.includes("RcCmdRestore")) {
      const raw = (newSettings.RcCmdRestore || "").trim();
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (!Array.isArray(parsed)) throw new Error("Restore JSON must be an array.");
          const restored = parsed.map((item, idx) => {
            if (!item.name || !item.cmd) {
              throw new Error(`Item ${idx} missing name or cmd`);
            }
            const cmdArray = Array.isArray(item.cmd) ? item.cmd : Array.isArray(Object.values(item.cmd)) ? Object.values(item.cmd) : null;
            if (!cmdArray) {
              throw new Error(`Item ${idx} cmd is not an array`);
            }
            // Backups made before command IDs existed have no id; DataStore keeps the current ID of the same name.
            return { id: item.id, previousNames: item.previousNames, name: String(item.name), cmd: new Uint8Array(cmdArray) };
          });
          this.dataStore.dataArray = restored;
          await this.dataStore.storeCommands();
          const newOffset = parseInt(newSettings.RcCmdPage || newSettings.RcCmdOffset || 0, 10) || 0;
          this._utils.debugLog(this, "Restore completed from RcCmdRestore JSON.");
          return { offset: newOffset, delay: 50 };
        } catch (err) {
          this._utils.debugLog(this, `Restore failed: ${err.message}`);
          throw new Error(`Restore failed: ${err.message}`);
        }
      }
    }

    if (changedKeys.includes("RcCmdSort")) {
      this._rcCmdSort = newSettings.RcCmdSort;
      this._utils.debugLog(this, `RcCmd display order changed to ${newSettings.RcCmdSort}.`);
    }
    let refresh = changedKeys.some((k) => RC_CMD_VIEW_KEYS.includes(k));

    for (let i = 0; i < changedKeys.length; i++) {
      const key = changedKeys[i];
      if (!/^RcCmd\d+$/.test(key)) continue;
      const oldName = oldSettings[key] || "";
      const newName = newSettings[key] || "";

      this._utils.debugLog(this, `Changed setting key: ${key}, Old value: ${oldName}, New value: ${newName}`);

      if (newName && newName.length > 0) {
        if (oldName && oldName.length > 0) {
          if (this.dataStore.findCommand(newName) >= 0) {
            this._utils.debugLog(this, `Error: Command ${newName} already exists`);
            throw new Error(this.homey.__("errors.save_settings_exist", { cmd: newName }));
          }
          // Rename the command if the old name exists and new name is provided
          const renamed = await this.dataStore.renameCommand(oldName, newName);
          if (renamed) {
            this._utils.debugLog(this, `Command renamed from ${oldName} to ${newName}`);
            refresh = true;
          } else {
            this._utils.debugLog(this, `Failed to rename command ${oldName} to ${newName}`);
          }
        } else {
          this._utils.debugLog(this, `Error: No old command found for new command ${newName}`);
          throw new Error(this.homey.__("errors.save_settings_nocmd", { cmd: newName }));
        }
      } else if (oldName && oldName.length > 0) {
        await this.dataStore.deleteCommand(oldName);
        this._utils.debugLog(this, `Command ${oldName} deleted.`);
        refresh = true;
      }
    }

    this._utils.debugLog(this, "Settings successfully updated.");
    if (refresh) return { offset: parseInt(newSettings.RcCmdPage || newSettings.RcCmdOffset || 0, 10) || 0, delay: 0 };
  }

  async stopRfLearning(session) {
    session?.assert();
    try {
      await runLocal(this, "stop", transport => {
        session?.assert();
        return transport.cancelRFSweep_rm4pro();
      });
    } catch (e) {
      this._utils.debugLog(this, "**> stopRfLearning error : " + e);
    }

    session?.assert();
    await this.setCapabilityValue("learnRFcmd", false).catch(this.error);
    session?.assert();
    await this.setCapabilityValue("learningStateRF", false).catch(this.error);

    session?.assert();
    this.learn = false;
  }

  async onCapabilityLearnRF(onoff) {
    this._utils.debugLog(this, `onCapabilityLearnRF called with onoff: ${onoff}`);
    if (onoff === false) {
      this._stopLocalLearning();
      await this.stopRfLearning(this._learningSession());
      return true;
    }
    return this.startRfLearning();
  }

  async startRfLearning(frequencyMHz = 0) {
    if (this.learn || this._localStopped) return true;
    if (this._rmQueue?.pending || this.learnTimeout) throw new Error("RM4 Pro is busy. Try learning again shortly.");
    let frequencyBytes = this._communicate.encodeRFFrequency_rm4pro(frequencyMHz);
    this._stopLocalLearning();
    this.learn = true;
    const session = this._learningSession();
    this.setCapabilityValue("learningStateRF", true).catch(this.error);
    setImmediate(() => this._trackLocalLearning((async () => {
      const prompt = async key => {
        session.assert();
        if (this.isSpeechOutputAvailable()) await this.homey.speechOutput.say(this.homey.__(key));
        else await this._localLearningWarning(this.homey.__(key), session);
        session.assert();
      };
      try {
        session.assert();
        if (frequencyBytes) {
          this._utils.debugLog(this, `Manual RF learning at ${frequencyMHz} MHz; skipping frequency sweep`);
        } else {
          await session.communication.enterRFSweep_rm4pro();
          session.assert();
          await prompt("rf_learn.long_press");
          frequencyBytes = await session.communication.checkRFData_rm4pro();
          session.assert();
        }
        const frequency = Buffer.from(frequencyBytes).readUInt32LE() / 1000;
        await this._localLearningWarning(`Frequency: ${frequency} MHz`, session);
        session.assert();
        await session.communication._delay(2000, () => {
          try { session.assert(); return false; } catch (_) { return true; }
        }, true);
        session.assert();
        await prompt("rf_learn.multi_presses");
        let data;
        const type = Number(this.getData().devtype);
        if (type === 0x279d || type === 0x27a9) {
          await session.communication.enter_learning();
          session.assert();
          data = await session.communication.check_IR_data_red();
        } else data = await session.communication.checkRFData2_rm4pro(frequencyBytes);
        session.assert();
        if (!data) throw new Error("No RF data received");
        let idx = 1;
        while (this.dataStore.dataArray.some(command => command.name === `rf-cmd${idx}`)) idx++;
        const cmdname = `rf-cmd${idx}`;
        const added = await this.dataStore.addCommand(cmdname, data);
        session.assert();
        if (!added) throw new Error("Learned RF command could not be saved");
        await this.storeCmdSetting(cmdname);
        session.assert();
        await this.stopRfLearning(session);
        await prompt("rf_learn.done");
      } catch (error) {
        try { session.assert(); } catch (_) { return false; }
        this._utils.debugLog(this, `Learning RF failed: ${error}`);
        await this.stopRfLearning(session);
        await prompt("rf_learn.error");
      }
    })()));
    return true;
  }

  /**
   * Checks if speech output is available on the current platform
   * @returns {boolean}
   */
  isSpeechOutputAvailable() {
    const platform = this.homey.platform;
    const platformVersion = this.homey.platformVersion;

    // Log the platform and platform version
    this._utils.debugLog(this, `SpeechOutput: platform=${platform}, platformVersion=${platformVersion}`);

    // Speech output is available only if the platform is "local" or undefined and the platform version is exactly 1
    if ((platform === "local" || platform === undefined) && platformVersion === 1) {
      return true;
    }

    // Otherwise, speech output is not available
    return false;
  }

  _stopClimatePolling() {
    if (this._climate?.timer != null) this.homey.clearTimeout(this._climate.timer);
    this._climate = null;
  }

  _configureClimatePolling(enabled) {
    this._stopClimatePolling();
    if (this._localStopped || Number(this.getData().devtype) === 0xaf8b) return;
    if (enabled === false) {
      this.log("RM4 Pro HTS2 polling disabled");
      return;
    }
    const state = this._climate = { interval: POLL_INTERVAL };
    const tick = async () => {
      if (state !== this._climate) return;
      state.timer = null;
      try {
        await this.pollTempHumidity();
      } finally {
        if (state === this._climate) state.timer = this.homey.setTimeout(tick, state.interval);
      }
    };
    state.timer = this.homey.setTimeout(tick, 0);
  }

  async pollTempHumidity() {
    const state = this._climate;
    if (this._localStopped || state === null || Number(this.getData?.().devtype) === 0xaf8b) return;
    // Drop background work instead of queueing it behind commands or interrupting learning.
    if (this.learn || this.learnTimeout || this._rmQueue?.pending || Date.now() < this._rmQueue?.retryAt) return;
    const active = () => !this._localStopped && state === this._climate;
    try {
      const { temperature, humidity } = await runLocal(this, "poll", transport => {
        if (!active()) throw new Error("HTS2 polling cancelled");
        return transport.checkTempHumidity_rm4pro();
      });
      if (!active()) return;
      const tempValue = temperature[0] + temperature[1] / 100;
      const humidityValue = humidity[0] + humidity[1] / 100;
      if (tempValue === 0 && humidityValue === 0) throw new Error("All-zero HTS2 reading. Check the sensor cable");
      if (state && state.interval !== POLL_INTERVAL) {
        state.interval = POLL_INTERVAL;
        this.log("RM4 Pro HTS2 readings restored");
      }
      for (const [capability, value] of [
        ["measure_temperature", tempValue], ["measure_humidity", humidityValue],
        ["measure_temperature_rm4", tempValue], ["measure_humidity_rm4", humidityValue],
      ]) {
        if (!active()) return;
        await this.setCapabilityValue(capability, value).catch(this.error);
      }
    } catch (err) {
      if (!active()) return;
      if (state && state.interval < MAX_POLL_INTERVAL) {
        state.interval = Math.min(MAX_POLL_INTERVAL, state.interval * 2);
        this.log(`RM4 Pro HTS2 retry in ${state.interval / 1000} s (${err.message})`);
      }
      this._utils.debugLog(this, `Error polling temperature and humidity: ${err.message}`);
    }
  }

  /**
   * This method will be called when a device has been removed.
   */
  async onDeleted() {
    super.onDeleted();
    await Promise.allSettled(this._localLearningTasks || []);
    try {
      this._utils.debugLog(this, "Device deleted; deleting stored commands");
      await this.dataStore.deleteAllCommands();
    } finally {
      this.stop_check_interval();
      if (this._communicate) this._communicate.destroy();
      this._communicate = null;
      if (this.homey?.app && typeof this.homey.app.unregisterRfDevice === "function") {
        this.homey.app.unregisterRfDevice(this);
      }
    }
  }
}

module.exports = RM4ProDevice;
