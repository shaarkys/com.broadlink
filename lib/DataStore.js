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

const fs = require("fs");
const crypto = require("crypto");
const BroadlinkUtils = require("./../lib/BroadlinkUtils.js");

// Different DataStore instances can address the same command file.
const operations = new Map();

// Names a command had before renames, kept so Flow cards saved before command IDs existed still resolve.
const MAX_PREVIOUS_NAMES = 20;

function validId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

function copyCommands(commands) {
  if (!Array.isArray(commands) || commands.some(item => !item || !item.name || !item.cmd)) {
    throw new Error("Invalid command storage structure");
  }
  return commands.map(item => {
    const copy = { name: item.name, cmd: new Uint8Array(Object.values(item.cmd)) };
    if (validId(item.id)) copy.id = item.id;
    if (Array.isArray(item.previousNames)) {
      const previousNames = item.previousNames.filter(name => typeof name === "string" && name.length > 0);
      if (previousNames.length) copy.previousNames = previousNames;
    }
    return copy;
  });
}

/**
 * Derives a command ID from its IR/RF code, which a rename does not change. The same code gets the same ID
 * again if the stored IDs are lost (an older app version rewrote the file, or storing the IDs failed).
 * Identical codes under different names get a numbered suffix.
 */
function commandId(cmd, used) {
  const base = crypto.createHash("sha256").update(Buffer.from(cmd)).digest("hex").slice(0, 16);
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  return id;
}

/**
 * Gives every command a unique stable ID and keeps previous names unambiguous.
 * A command without a valid unique ID reuses the reference ID of the same name when free, otherwise gets one from its code.
 * A previous name is dropped when it is any command's current name or already kept by an earlier command.
 *
 * @return {{ commands: Array, changed: boolean }}
 */
function normalizeCommands(commands, reference = []) {
  const source = copyCommands(commands);
  const used = new Set();
  const ids = source.map(item => {
    if (!validId(item.id) || used.has(item.id)) return null;
    used.add(item.id);
    return item.id;
  });
  const referenceIds = new Map();
  for (const item of reference) {
    if (item && validId(item.id) && !referenceIds.has(item.name)) referenceIds.set(item.name, item.id);
  }
  const currentNames = new Set(source.map(item => item.name));
  const claimed = new Set();
  const assigned = [];
  let changed = false;
  const result = source.map((item, index) => {
    let id = ids[index];
    if (!id) {
      const reused = referenceIds.get(item.name);
      id = reused && !used.has(reused) ? reused : commandId(item.cmd, used);
      used.add(id);
    }
    const previousNames = [];
    for (const name of item.previousNames || []) {
      if (currentNames.has(name) || claimed.has(name)) continue;
      const existing = previousNames.indexOf(name);
      if (existing >= 0) previousNames.splice(existing, 1);
      previousNames.push(name);
    }
    while (previousNames.length > MAX_PREVIOUS_NAMES) previousNames.shift();
    previousNames.forEach(name => claimed.add(name));
    const normalized = { id, name: item.name, cmd: item.cmd };
    if (previousNames.length) normalized.previousNames = previousNames;
    if (id !== item.id) assigned.push(`"${item.name}" -> ${id}${item.id ? ` (replaces ${item.id})` : ""}`);
    if (id !== item.id || JSON.stringify(previousNames) !== JSON.stringify(item.previousNames || [])) changed = true;
    return normalized;
  });
  return { commands: result, changed, assigned };
}

class DataStore {
  /**
   *
   * holds an Array with records:
   *    {
   *       id             [String]   stable ID referenced by Flow cards; never changes on rename
   *       name           [String]
   *       cmd            [Uint8Array]
   *       previousNames  [String[]] optional; earlier names for Flow cards saved before IDs existed
   *    }
   *
   * Note: the 'name' is also stored in the device settings.
   * the Array and the Settings may have a different order of names.
   */

  /**
   * Class constructor, needed to define class-variables
   */

  constructor(storeName, homey) {
    this.dataArray = [];
    this._committedData = [];
    this.storeName = storeName;
    this._utils = new BroadlinkUtils(homey);
  }

  /**
   * @returns: -1 if not found, index-in-array otherwise
   */
  findCommand(cmdName) {
    for (var i = 0, len = this.dataArray.length; i < len; i++) {
      if (this.dataArray[i].name === cmdName) {
        return i;
      }
    }
    return -1;
  }

  /**
   * saveOnCloseEvent() is called during init and registeres the unload event. The unload
   * event is called just before the app is being closed (for instance when the app is updated,
   * homey is shutting down).
   */
  //saveOnCloseEvent() {
  //
  //   Homey.on( 'unload', function() {
  //      this._utils.debugLog(this, "unload called");
  //      this.storeCommands();
  //   });
  //}

  _fileName() { return `/userdata/${this.storeName}.json`; }

  _enqueue(action) {
    const fileName = this._fileName();
    const operation = (operations.get(fileName) || Promise.resolve()).then(action);
    const settled = operation.catch(() => {});
    operations.set(fileName, settled);
    settled.then(() => { if (operations.get(fileName) === settled) operations.delete(fileName); });
    return operation;
  }

  _publish(commands) {
    this._committedData = copyCommands(commands);
    this.dataArray = copyCommands(commands);
  }

  async _readStored() {
    let data;
    try { data = await fs.promises.readFile(this._fileName(), "utf8"); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
    return copyCommands(JSON.parse(data));
  }

  /**
   * Reads the stored commands and gives them stable IDs. Commands stored by older app versions
   * get their IDs here once; they are saved immediately so the IDs stay the same after a restart.
   */
  async _load() {
    const { commands, changed, assigned } = normalizeCommands(await this._readStored(), this._committedData);
    if (changed) {
      if (assigned.length) this._utils.debugLog(this, `Command ID migration started for ${assigned.length} of ${commands.length} command(s): ${assigned.join(", ")}`);
      try {
        await this._persist(commands);
        this._utils.debugLog(this, `Command ID migration stored for ${commands.length} command(s).`);
      } catch (error) {
        // IDs come from the command code, so the same IDs are derived again on the next start.
        this._utils.debugLog(this, `**> Command ID migration could not be stored; it is retried on the next start: ${error.message}`);
      }
    }
    return commands;
  }

  async _persist(commands) {
    const fileName = this._fileName();
    const tempFileName = `${fileName}.tmp`;
    const maxRetries = 3;
    const data = JSON.stringify(commands);
  
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        // Check if data is null, undefined, or an empty string
        if (!data || data === "null" || data === "undefined") {
          throw new Error("Data is null, undefined, or an empty string");
        }
  
        this._utils.debugLog(this, `Storing commands to temporary file: ${tempFileName} (Attempt ${attempt})`);
  
        // Write data to a temporary file
        await fs.promises.writeFile(tempFileName, data);
  
        // Validate the temporary file
        const tempFileData = await fs.promises.readFile(tempFileName, "utf8");
        const tempParsedData = JSON.parse(tempFileData);
  
        // Additional validation: Ensure structure matches expected format
        if (!Array.isArray(tempParsedData) || tempParsedData.some((item) => !item || !item.name || !item.cmd)) {
          throw new Error("Validation failed: Temporary file structure is invalid");
        }
  
        // Rename the temporary file to the target file
        await fs.promises.rename(tempFileName, fileName);
        this._utils.debugLog(this, `**> Data successfully stored <**`);
        return;
      } catch (err) {
        this._utils.debugLog(this, `**> Storing dataArray failed (Attempt ${attempt}): ${err}`);
        if (attempt === maxRetries) {
          throw new Error(`Failed to store commands after ${maxRetries} attempts: ${err}`);
        }
      }
    }
  }

  /**
   * saveUserData() saves the user data into a JSON file on the filesystem
   */
  async storeCommands() {
    let candidate;
    let assigned;
    try { ({ commands: candidate, assigned } = normalizeCommands(this.dataArray, this._committedData)); }
    catch (error) { this.dataArray = copyCommands(this._committedData); throw error; }
    if (assigned.length) this._utils.debugLog(this, `Command IDs assigned while storing ${candidate.length} command(s): ${assigned.join(", ")}`);
    return this._enqueue(async () => {
      try {
        await this._persist(candidate);
        this._publish(candidate);
      } catch (error) {
        this.dataArray = copyCommands(this._committedData);
        throw error;
      }
    });
  }
 

  /**
   * @params callback    function called once all data has been read
   */
  async readCommands(callback) {
    await this._enqueue(async () => {
      const commands = await this._load();
      this._publish(commands);
    });
    // Callbacks may perform storage operations, so run them outside the queue.
    if (typeof callback === "function") await callback();
  }

  /**
   *
   */
  async deleteAllCommands() {
    return this._enqueue(async () => {
      try { await fs.promises.unlink(this._fileName()); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      this._publish([]);
      this._utils.debugLog(this, "Command storage deleted.");
    });
  }
  

  /**
   * @return: true if command stored, false otherwise
   */
  async addCommand(cmdName, data) {
    try {
      const command = copyCommands([{ name: cmdName, cmd: data }])[0];
      return await this._enqueue(async () => {
        const stored = await this._load();
        if (stored.some(item => item.name === cmdName)) { this._publish(stored); return false; }
        const candidate = normalizeCommands([...stored, command], stored).commands;
        await this._persist(candidate);
        this._publish(candidate);
        this._utils.debugLog(this, `Command "${cmdName}" stored with ID ${candidate[candidate.length - 1].id}.`);
        return true;
      });
    } catch (err) {
      this._utils.debugLog(this, `**> Failed to add command: ${err.message}`);
      return false;
    }
  }

  /**
   *
   */
  async deleteCommand(cmdName) {
    try {
      await this._enqueue(async () => {
        const commands = await this._load();
        // Filter out the command to be deleted
        const candidate = commands.filter(item => item.name !== cmdName);
        await this._persist(candidate);
        this._publish(candidate);
        const removed = commands.filter(item => item.name === cmdName).map(item => item.id);
        if (removed.length) this._utils.debugLog(this, `Command "${cmdName}" (ID ${removed.join(", ")}) deleted; Flow cards using it now fail.`);
      });
    } catch (err) {
      // Log any errors
      this._utils.debugLog(this, `**> Failed to delete command: ${err.message}`);
      throw err;
    }
  }

  /**
   * @return: true if renamed, false otherwise
   */
  async renameCommand(oldName, newName) {
    try {
      return await this._enqueue(async () => {
        const stored = await this._load();
        const element = stored.findIndex(item => item.name === oldName);
        if (stored.some(item => item.name === newName) || element < 0) { this._publish(stored); return false; }
        // The ID is unchanged; the old name is kept so Flow cards saved with only the name still resolve.
        stored[element].previousNames = [...(stored[element].previousNames || []), oldName];
        stored[element].name = newName;
        const candidate = normalizeCommands(stored, stored).commands;
        await this._persist(candidate);
        this._publish(candidate);
        this._utils.debugLog(this, `Command ID ${candidate[element].id} renamed from "${oldName}" to "${newName}"; Flow cards keep using it.`);
        return true;
      });
    } catch (err) {
      // Log any errors
      this._utils.debugLog(this, `**> Failed to rename command: ${err.message}`);
      return false;
    }
  }

  /**
   * Moves a command within the saved order. IDs and names are unchanged, so Flow cards are not affected.
   *
   * @param offset  non-zero integer; negative moves towards the start
   * @return true if moved, false if it was already at the start or end
   */
  async moveCommand(cmdName, offset) {
    const step = Number(offset);
    if (!Number.isInteger(step) || step === 0) throw new Error("Invalid move offset");
    return this._enqueue(async () => {
      const stored = await this._load();
      const index = stored.findIndex(item => item.name === cmdName);
      if (index < 0) { this._publish(stored); throw new Error("Command not found"); }
      const target = Math.max(0, Math.min(stored.length - 1, index + step));
      if (target === index) { this._publish(stored); return false; }
      const [command] = stored.splice(index, 1);
      stored.splice(target, 0, command);
      await this._persist(stored);
      this._publish(stored);
      this._utils.debugLog(this, `Command "${cmdName}" (ID ${command.id}) moved from position ${index + 1} to ${target + 1}.`);
      return true;
    });
  }

  /**
   * @return {Uint8Array} commanddata
   */
  getCommandData(cmdName) {
    try {
      let element = this.findCommand(cmdName);
      if (element >= 0) {
        this._utils.debugLog(this, `Command data for ${cmdName} found.`);
        return this.dataArray[element].cmd;
      } else {
        this._utils.debugLog(this, `Command data for ${cmdName} not found.`);
        throw new Error(`Command ${cmdName} not found.`);
      }
    } catch (err) {
      this._utils.debugLog(this, `**> Error retrieving command data: ${err.message}`);
      throw err;
    }
  }
  

  /**
   * Get a list of the names of all commands
   */
  getCommandNameList() {
    try {
      const nameList = this.dataArray.map(item => item.name);
      this._utils.debugLog(this, `Command name list generated: ${nameList}`);
      return nameList;
    } catch (err) {
      this._utils.debugLog(this, `**> Error generating command name list: ${err.message}`);
      return [];
    }
  }

  /**
   * Finds the command a Flow card argument refers to.
   * Order: stable ID, then current name, then a previous name (Flow cards saved before IDs existed).
   *
   * @param ref  Flow argument { id?, name } or a command name
   * @return the command record, or null
   */
  resolveCommand(ref) {
    if (typeof ref === "string") ref = { name: ref };
    if (!ref || typeof ref !== "object") return null;
    if (validId(ref.id)) {
      const byId = this.dataArray.find(item => item.id === ref.id);
      if (byId) {
        if (byId.name !== ref.name) this._utils.debugLog(this, `Flow command ID ${byId.id} ("${ref.name}" in the Flow card) is now named "${byId.name}".`);
        return byId;
      }
    }
    if (typeof ref.name !== "string" || !ref.name) return null;
    const unknownId = validId(ref.id) ? `ID ${ref.id} not found; ` : "";
    const byName = this.dataArray.find(item => item.name === ref.name);
    if (byName) {
      if (unknownId) this._utils.debugLog(this, `Flow command ${unknownId}resolved by name "${ref.name}" to ID ${byName.id}.`);
      return byName;
    }
    const byPreviousName = this.dataArray.find(item => Array.isArray(item.previousNames) && item.previousNames.includes(ref.name));
    if (byPreviousName) this._utils.debugLog(this, `Flow command ${unknownId}previous name "${ref.name}" resolved to "${byPreviousName.name}" (ID ${byPreviousName.id}).`);
    return byPreviousName || null;
  }

  /**
   * Like resolveCommand(), but throws an actionable error when the command no longer exists.
   */
  requireFlowCommand(ref) {
    const command = this.resolveCommand(ref);
    if (command) return command;
    const name = ref && typeof ref === "object" ? ref.name : ref;
    const id = ref && typeof ref === "object" && ref.id ? ` (ID ${ref.id})` : " (no ID; Flow card saved before command IDs)";
    this._utils.debugLog(this, `Flow command "${name}"${id} not found.`);
    throw new Error(`Command "${name || "unknown"}" was not found. It may have been deleted; select the command again in the Flow card.`);
  }

  /**
   * Autocomplete items for Flow cards; the ID is saved in the Flow so a later rename does not break it.
   */
  getFlowAutocompleteList() {
    const list = [];
    for (let i = this.dataArray.length - 1; i >= 0; i--) {
      list.push({ id: this.dataArray[i].id, name: this.dataArray[i].name });
    }
    return list;
  }

  /**
   * Whether a "specific command sent" trigger argument matches the sent command.
   *
   * @param ref    the Flow card argument
   * @param state  trigger state { variable: sent command name, id: sent command ID }
   */
  matchesFlowCommand(ref, state) {
    const command = this.resolveCommand(ref);
    if (command && state && validId(state.id)) return command.id === state.id;
    return Boolean(ref && state && ref.name === state.variable);
  }
}

module.exports = DataStore;
