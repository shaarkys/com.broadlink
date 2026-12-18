function saveDebugSettings(Homey) {
  var compatmode = document.getElementById("compatmode") ? document.getElementById("compatmode").checked : false;
  var debuglog = document.getElementById("debuglog") ? document.getElementById("debuglog").checked : false;
  var currentSettings = {
    compat: compatmode,
    logging: debuglog,
  };
  Homey.set("DebugSettings", currentSettings);
}

const rfState = {
  devices: [],
  selectedMac: "",
  commands: [],
  commandsRevision: 0,
  prontoResult: null,
  sort: "stored",
};
const RF_SORT_MODES = ["stored", "newest", "az", "za"];
const RF_SORT_SETTING = "rfCommandSort";
const TRASH_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4l1-2zm-3 6h12l-1 12H7L6 9zm4 2v8h2v-8h-2zm4 0v8h2v-8h-2z"/></svg>';

// Browser copy of lib/CommandOrder.js sortCommandNames(); keep both in step.
function compareCommandNames(a, b) {
  const first = String(a);
  const second = String(b);
  return first.localeCompare(second, undefined, { numeric: true, sensitivity: "base" }) || (first < second ? -1 : first > second ? 1 : 0);
}

function sortCommandNames(names, mode) {
  const list = Array.isArray(names) ? names.slice() : [];
  if (mode === "newest") return list.reverse();
  if (mode === "az") return list.sort(compareCommandNames);
  if (mode === "za") return list.sort((a, b) => compareCommandNames(b, a));
  return list;
}

function iconButton(className, label, content) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `icon ${className}`;
  button.title = label;
  button.setAttribute("aria-label", label);
  if (content.startsWith("<svg")) button.innerHTML = content;
  else button.textContent = content;
  return button;
}
let rfActionQueue = Promise.resolve();

function settingsGet(Homey, key) {
  return new Promise((resolve, reject) => {
    Homey.get(key, (err, value) => {
      if (err) return reject(err);
      resolve(value);
    });
  });
}

function settingsSet(Homey, key, value) {
  return new Promise((resolve, reject) => {
    Homey.set(key, value, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function askDeleteConfirmation(Homey, cmdName) {
  const message = `Delete command "${cmdName}"?`;
  if (Homey && typeof Homey.confirm === "function") {
    return new Promise((resolve) => {
      Homey.confirm(message, "warning", (err, confirmed) => {
        if (err) {
          console.error(err);
          resolve(false);
          return;
        }
        resolve(Boolean(confirmed));
      });
    });
  }
  if (typeof window !== "undefined" && typeof window.confirm === "function") {
    return Promise.resolve(window.confirm(message));
  }
  return Promise.resolve(true);
}

async function waitForResult(Homey, requestId, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await settingsGet(Homey, "rfManagerResult");
    if (result && result.requestId === requestId) {
      if (result.ok) return result;
      throw new Error(result.error || "RF manager action failed");
    }
    await delay(200);
  }
  throw new Error("Timed out waiting for RF manager");
}

async function callAction(Homey, action) {
  const requestId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const request = Object.assign({}, action, { requestId });
  // The settings bridge has one result slot; wait for it before starting another request.
  const pending = rfActionQueue.then(async () => {
    await settingsSet(Homey, "rfManagerAction", request);
    return waitForResult(Homey, requestId, 4000);
  });
  rfActionQueue = pending.catch(() => {});
  return pending;
}

function setUsageText(text) {
  const usageEl = document.getElementById("rf-usage");
  if (usageEl) usageEl.textContent = text || "";
}

function renderDeviceSelect() {
  const select = document.getElementById("rf-device-select");
  if (!select) return;
  select.innerHTML = "";
  rfState.devices.forEach((device) => {
    const option = document.createElement("option");
    option.value = device.mac;
    option.textContent = `${device.name} (${device.driverId || "RM"})`;
    select.appendChild(option);
  });
  if (rfState.selectedMac) {
    select.value = rfState.selectedMac;
  }
  renderRfLearning();
}

function renderRfLearning() {
  const panel = document.getElementById("rf-learning");
  const device = rfState.devices.find((entry) => entry.mac === rfState.selectedMac);
  if (panel) panel.hidden = device?.driverId !== "RM4_pro";
  const status = document.getElementById("rf-learn-status");
  if (status) status.textContent = "";
}

async function onLearnRF(Homey) {
  const input = document.getElementById("rf-frequency");
  const button = document.getElementById("rf-learn");
  const status = document.getElementById("rf-learn-status");
  if (!input.reportValidity()) return;
  const frequencyMHz = input.value.trim() === "" ? 0 : Number(input.value);
  const selectedMac = rfState.selectedMac;
  button.disabled = true;
  status.textContent = "Starting RF learning…";
  try {
    await callAction(Homey, { type: "learnRF", mac: selectedMac, frequencyMHz });
    if (rfState.selectedMac === selectedMac) {
      status.textContent = frequencyMHz
        ? `Learning started at ${frequencyMHz} MHz. Press the remote button repeatedly. Follow the device's learning status, then refresh commands after learning finishes.`
        : "Automatic scanning started. Hold the remote button, then follow the device's learning instructions. Refresh commands after learning finishes.";
    }
  } catch (err) {
    if (rfState.selectedMac === selectedMac) status.textContent = err.message || "Could not start RF learning.";
  } finally {
    button.disabled = false;
  }
}

function renderCommands() {
  const list = document.getElementById("rf-command-list");
  if (!list) return;
  list.innerHTML = "";

  if (!rfState.selectedMac) {
    list.innerHTML = '<div class="rf-empty">Select a device to view learned commands.</div>';
    setUsageText("");
    return;
  }

  if (!rfState.commands.length) {
    list.innerHTML = '<div class="rf-empty">No learned commands stored yet. Learn an IR command on the device, then refresh.</div>';
    return;
  }

  // Moving changes the saved order, so it is offered only while the saved order is shown.
  const movable = rfState.sort === "stored";
  const lastIndex = rfState.commands.length - 1;
  sortCommandNames(rfState.commands, rfState.sort).forEach((name, index) => {
    const row = document.createElement("div");
    row.className = "rf-row";

    const input = document.createElement("input");
    input.type = "text";
    input.value = name;
    input.dataset.original = name;

    const actions = document.createElement("div");
    actions.className = "actions";

    const saveBtn = iconButton("primary", `Rename "${name}"`, "\u2713");
    saveBtn.disabled = true;
    saveBtn.addEventListener("click", () => onRenameCommand(name, input.value.trim()));

    const prontoBtn = iconButton("pronto", `Generate Pronto Hex for "${name}"`, "Hex");
    prontoBtn.addEventListener("click", () => onGeneratePronto(name));

    const deleteBtn = iconButton("delete", `Delete "${name}"`, TRASH_ICON);
    deleteBtn.addEventListener("click", () => onDeleteCommand(name));

    input.setAttribute("aria-label", `Command name ${index + 1}`);
    input.addEventListener("input", () => {
      const value = input.value.trim();
      saveBtn.disabled = !value || value === name;
    });
    input.addEventListener("keyup", (ev) => {
      if (ev.key === "Enter") {
        onRenameCommand(name, input.value.trim());
      }
    });

    if (movable) {
      const upBtn = iconButton("move", `Move "${name}" up`, "\u25B2");
      upBtn.disabled = index === 0;
      upBtn.addEventListener("click", () => onMoveCommand(name, -1));
      const downBtn = iconButton("move", `Move "${name}" down`, "\u25BC");
      downBtn.disabled = index === lastIndex;
      downBtn.addEventListener("click", () => onMoveCommand(name, 1));
      actions.appendChild(upBtn);
      actions.appendChild(downBtn);
    }
    actions.appendChild(saveBtn);
    actions.appendChild(prontoBtn);
    actions.appendChild(deleteBtn);
    row.appendChild(input);
    row.appendChild(actions);
    list.appendChild(row);
  });
}

function renderProntoResult() {
  const panel = document.getElementById("pronto-result");
  const output = document.getElementById("pronto-output");
  const summary = document.getElementById("pronto-summary");
  const warnings = document.getElementById("pronto-warnings");
  if (!panel || !output || !summary || !warnings) return;

  const result = rfState.prontoResult;
  if (!result) {
    panel.hidden = true;
    output.value = "";
    warnings.innerHTML = "";
    return;
  }

  panel.hidden = false;
  output.value = result.prontoHex || "";
  summary.textContent = `${result.cmdName} · ${result.carrierHz} Hz assumed carrier · ${result.burstPairs} burst pair(s) · Homey repetitions: ${result.suggestedHomeyRepetitions}`;
  warnings.innerHTML = "";
  (result.warnings || []).forEach((warning) => {
    const item = document.createElement("li");
    item.textContent = warning;
    warnings.appendChild(item);
  });
}

async function loadDevices(Homey) {
  try {
    await callAction(Homey, { type: "refreshDevices" });
    const devices = await settingsGet(Homey, "rfDevices");
    rfState.devices = Array.isArray(devices) ? devices : [];
    const previousSelection = rfState.selectedMac;
    if (!previousSelection || !rfState.devices.find((d) => d.mac === previousSelection)) {
      rfState.selectedMac = rfState.devices[0]?.mac || "";
    }
    if (!rfState.devices.length) {
      setUsageText("No RF devices registered yet.");
    }
    renderDeviceSelect();
    if (rfState.selectedMac) {
      await loadCommands(Homey);
    } else {
      renderCommands();
    }
  } catch (err) {
    console.error(err);
    Homey.alert(err && err.message ? err.message : "Failed to load RF devices.", "error");
  }
}

async function loadCommands(Homey) {
  const mac = rfState.selectedMac;
  const revision = ++rfState.commandsRevision;
  const current = () => revision === rfState.commandsRevision && mac === rfState.selectedMac;
  rfState.commands = [];
  renderCommands();
  if (!mac) {
    return;
  }
  setUsageText("Loading commands…");
  try {
    await callAction(Homey, { type: "refreshCommands", mac });
    if (!current()) return;
    const commands = await settingsGet(Homey, `rfCommands_${mac}`);
    if (!current()) return;
    rfState.commands = Array.isArray(commands) ? commands : [];
    setUsageText(`${rfState.commands.length} command(s) stored`);
    renderCommands();
  } catch (err) {
    if (!current()) return;
    console.error(err);
    Homey.alert("Failed to load commands for this device.", "error");
  }
}

async function onGeneratePronto(cmdName) {
  const mac = rfState.selectedMac;
  const carrierInput = document.getElementById("pronto-carrier");
  const carrierHz = Number(carrierInput ? carrierInput.value : 38000);
  try {
    const result = await callAction(Homey, {
      type: "generatePronto",
      mac,
      cmdName,
      carrierHz,
    });
    if (rfState.selectedMac !== mac) return;
    rfState.prontoResult = result;
    renderProntoResult();
  } catch (err) {
    if (rfState.selectedMac !== mac) return;
    console.error(err);
    Homey.alert(err && err.message ? err.message : "Pronto Hex conversion failed", "error");
  }
}

async function copyProntoOutput(Homey) {
  const output = document.getElementById("pronto-output");
  if (!output || !output.value) return;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(output.value);
    } else {
      output.focus();
      output.select();
      document.execCommand("copy");
    }
    Homey.alert("Pronto Hex copied. Use repetitions 1 for the first Homey test.", "info");
  } catch (err) {
    output.focus();
    output.select();
    Homey.alert("Automatic copy failed. The Pronto Hex has been selected for manual copying.", "warning");
  }
}

async function onRenameCommand(oldName, newName) {
  const mac = rfState.selectedMac;
  if (!newName || newName === oldName) {
    return;
  }
  try {
    await callAction(Homey, { type: "renameCommand", mac, oldName, newName });
    if (rfState.selectedMac !== mac) return;
    await loadCommands(Homey);
    Homey.alert(`Renamed to ${newName}`, "info");
  } catch (err) {
    if (rfState.selectedMac !== mac) return;
    console.error(err);
    Homey.alert(err && err.message ? err.message : "Rename failed", "error");
  }
}

async function onMoveCommand(cmdName, offset) {
  const mac = rfState.selectedMac;
  try {
    await callAction(Homey, { type: "moveCommand", mac, cmdName, offset });
    if (rfState.selectedMac !== mac) return;
    await loadCommands(Homey);
  } catch (err) {
    if (rfState.selectedMac !== mac) return;
    console.error(err);
    Homey.alert(err && err.message ? err.message : "Move failed", "error");
  }
}

function renderSortSelect() {
  const select = document.getElementById("rf-sort");
  if (select) select.value = rfState.sort;
}

function onSortChange(Homey, mode) {
  if (!RF_SORT_MODES.includes(mode)) return;
  rfState.sort = mode;
  renderCommands();
  settingsSet(Homey, RF_SORT_SETTING, mode).catch((err) => console.error(err));
}

async function loadSortSetting(Homey) {
  try {
    const mode = await settingsGet(Homey, RF_SORT_SETTING);
    if (RF_SORT_MODES.includes(mode) && mode !== rfState.sort) {
      rfState.sort = mode;
      renderCommands();
    }
  } catch (err) {
    console.error(err);
  }
  renderSortSelect();
}

async function onDeleteCommand(cmdName) {
  const mac = rfState.selectedMac;
  const confirmed = await askDeleteConfirmation(Homey, cmdName);
  if (!confirmed || rfState.selectedMac !== mac) return;
  try {
    await callAction(Homey, { type: "deleteCommand", mac, cmdName });
    if (rfState.selectedMac !== mac) return;
    await loadCommands(Homey);
  } catch (err) {
    if (rfState.selectedMac !== mac) return;
    console.error(err);
    Homey.alert("Delete failed", "error");
  }
}

function wireRfEvents(Homey) {
  const select = document.getElementById("rf-device-select");
  const refreshDevicesBtn = document.getElementById("rf-refresh-devices");
  const refreshCommandsBtn = document.getElementById("rf-refresh-commands");
  const copyProntoBtn = document.getElementById("pronto-copy");
  const learnRfBtn = document.getElementById("rf-learn");
  const sortSelect = document.getElementById("rf-sort");

  if (select) {
    select.addEventListener("change", (ev) => {
      rfState.selectedMac = ev.target.value;
      rfState.prontoResult = null;
      renderRfLearning();
      renderProntoResult();
      loadCommands(Homey);
    });
  }
  if (refreshDevicesBtn) {
    refreshDevicesBtn.addEventListener("click", () => {
      loadDevices(Homey);
    });
  }
  if (refreshCommandsBtn) {
    refreshCommandsBtn.addEventListener("click", () => loadCommands(Homey));
  }
  if (copyProntoBtn) {
    copyProntoBtn.addEventListener("click", () => copyProntoOutput(Homey));
  }
  if (learnRfBtn) {
    learnRfBtn.addEventListener("click", () => onLearnRF(Homey));
  }
  if (sortSelect) {
    sortSelect.addEventListener("change", (ev) => onSortChange(Homey, ev.target.value));
  }
}

function bindDebugSettings(Homey) {
  var compatmodeElement = document.getElementById("compatmode");
  var debuglogElement = document.getElementById("debuglog");

  if (compatmodeElement) {
    compatmodeElement.addEventListener("change", function () {
      saveDebugSettings(Homey);
    });
  }
  if (debuglogElement) {
    debuglogElement.addEventListener("change", function () {
      saveDebugSettings(Homey);
    });
  }
}

function loadDebugSettings(Homey) {
  Homey.get("DebugSettings", function (error, currentSettings) {
    if (error || !currentSettings) {
      if (error) {
        Homey.alert(error, "error", null);
      }
      return;
    }
    var compatmodeElement = document.getElementById("compatmode");
    var debuglogElement = document.getElementById("debuglog");
    if (compatmodeElement) {
      compatmodeElement.checked = currentSettings.compat || false;
    }
    if (debuglogElement) {
      debuglogElement.checked = currentSettings.logging || false;
    }
  });
}

async function onHomeyReady(Homey) {
  bindDebugSettings(Homey);
  loadDebugSettings(Homey);
  wireRfEvents(Homey);
  Homey.ready();
  // Optional; the command list must not wait for the saved order.
  loadSortSetting(Homey);
  await loadDevices(Homey);
}
