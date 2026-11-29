"use strict";

const crypto = require("crypto");
const { BroadlinkCloud, MagicHomeCloud, extractCredentials, isRMMaxEndpoint } = require("./BroadlinkCloud");
const { magicProfile } = require("./RMMaxMagic");

const text = value => typeof value === "string" && value.trim().length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
const clone = value => JSON.parse(JSON.stringify(value));

function clientFor(session) {
  if (session && session.provider === "broadlink_eu") return new BroadlinkCloud(session);
  if (session && session.provider === "magic_home") return new MagicHomeCloud(session);
  throw new Error("Unsupported cloud account");
}

function credentialFingerprint(hub) {
  const credentials = extractCredentials(hub);
  return credentials ? crypto.createHash("sha256").update(JSON.stringify(credentials)).digest("hex") : null;
}

function deviceId(session, hub) {
  return `${session.provider}:${hub.endpointId}`;
}

function inventorySummary(endpoints) {
  return {
    devices: endpoints.length,
    hubs: endpoints.filter(isRMMaxEndpoint).length,
    credentialSets: endpoints.filter(endpoint => extractCredentials(endpoint)).length,
  };
}

// Only protocol labels from this allowlist may enter diagnostic logs.
const MAGIC_ACTIONS = new Set(["ChangePowerState", "ChangeChannel", "AdjustChannel", "AdjustVolume", "SetVolume", "SetMute", "Play", "Pause", "Resume", "Next", "Previous", "SetBrightness", "SetColorTemp", "SetColor", "UpTrip", "DownTrip", "SetPercentage", "SetMode", "SetWindSpeed", "SetFixedTargetTemperature"]);
const MAGIC_PROPERTIES = new Set(["power", "powerState", "temperature", "humidity", "channelNumber", "channelName", "channelSteps", "volume", "volumeSteps", "mute", "brightness", "colortemp", "color", "percentage", "mode", "windSpeed", "fixedTargetTemperature"]);
const MAGIC_CATEGORIES = new Set(["TV", "TELEVISION", "REMOTE", "REMOTE_CONTROL", "CUSTOMIZED", "HUB", "GATEWAY", "SWITCH", "LIGHT", "AIR_CONDITIONER", "CLIMATE", "CURTAIN", "FAN", "OTHER"]);
const MAGIC_INTERFACES = new Set(["DNA.CustomizedRemoteControl", "DNA.PowerControl", "DNA.ChannelControl", "DNA.VolumeControl", "DNA.PlaybackControl", "DNA.PlaybackController", "DNA.FreeControl", "DNA.BrightnessControl", "DNA.ColorControl", "DNA.ColorTempControl", "DNA.PercentageControl", "DNA.ThermostatControl", "DNA.WindSpeedControl", "DNA.TemperatureSensor", "DNA.HumiditySensor"]);
function magicEndpointDiagnostics(endpoints) {
  const limit = 20;
  return endpoints.slice(0, limit).map((endpoint, index) => {
    const parent = typeof endpoint.parentId === "string" && endpoint.parentId ? endpoints.findIndex(item => item.endpointId === endpoint.parentId) : -1;
    const categories = Array.isArray(endpoint.displayCategories) ? endpoint.displayCategories : [];
    const capabilities = Array.isArray(endpoint.capabilities) ? endpoint.capabilities : [];
    const actionNames = new Set(), propertyNames = new Set(), interfaceNames = new Set();
    let customRemoteActions = 0;
    let actions = 0, properties = 0, interfaces = 0;
    for (const cap of capabilities.slice(0, 32)) {
      if (!cap || typeof cap !== "object") continue;
      if (typeof cap.interface === "string" && cap.interface) interfaces++;
      const a = Array.isArray(cap.actions?.supported) ? cap.actions.supported : [];
      const p = Array.isArray(cap.properties?.supported) ? cap.properties.supported : [];
      if (MAGIC_INTERFACES.has(cap.interface)) interfaceNames.add(cap.interface);
      if (cap.interface === "DNA.CustomizedRemoteControl") customRemoteActions += a.length;
      actions += a.length; properties += p.length;
      for (const item of a.slice(0, 64)) if (item && MAGIC_ACTIONS.has(item.name)) actionNames.add(item.name);
      for (const item of p.slice(0, 64)) if (item && MAGIC_PROPERTIES.has(item.name)) propertyNames.add(item.name);
    }
    return { index: index + 1, rmMaxMatch: isRMMaxEndpoint(endpoint), parent: parent >= 0 ? parent + 1 : (endpoint.parentId ? "external" : "none"),
      categories: [...new Set(categories.slice(0, 16).filter(category => MAGIC_CATEGORIES.has(category)))],
      otherCategories: categories.slice(0, 16).filter(category => !MAGIC_CATEGORIES.has(category)).length,
      capabilities: capabilities.length, inspectedCapabilities: Math.min(capabilities.length, 32), interfaces, actions, properties,
      knownInterfaces: [...interfaceNames].sort(), customRemoteActions,
      knownActions: [...actionNames].sort(), knownProperties: [...propertyNames].sort() };
  });
}

// A name is a selector only inside its own remote. Reject ambiguous names and sequences.
function commandsForRemote(endpoint, remote) {
  const counts = new Map();
  for (const command of remote.irData) {
    if (text(command.name)) counts.set(command.name, (counts.get(command.name) || 0) + 1);
  }
  const commands = [];
  let skipped = 0;
  for (const command of remote.irData) {
    const code = command.codeList && command.codeList.length === 1 && command.codeList[0].code;
    if (!text(command.name) || counts.get(command.name) !== 1 || typeof code !== "string" ||
        code.length > 131072 || !/^(?:[\da-f]{2})+$/i.test(code)) {
      skipped++;
      continue;
    }
    const id = crypto.createHash("sha256").update(JSON.stringify([endpoint.endpointId, command.name])).digest("hex");
    commands.push({ id, name: `${text(endpoint.friendlyName) ? endpoint.friendlyName : "Remote"} / ${command.name}`,
      remoteId: endpoint.endpointId, code: code.toLowerCase() });
  }
  return { commands, skipped };
}

function previousCommandsForHub(previous, session, hub) {
  const mac = value => typeof value === "string" ? value.replace(/[:-]/g, "").toLowerCase() : "";
  if (previous?.session?.provider !== "broadlink_eu" || previous.session.userId !== session.userId ||
      previous.session.familyId !== session.familyId || previous.hub?.endpointId !== hub.endpointId ||
      !/^[0-9a-f]{12}$/.test(mac(hub.mac)) || mac(previous.hub.mac) !== mac(hub.mac) ||
      !Array.isArray(previous.commands) || !previous.commands.length ||
      !previous.commands.every(command => typeof command?.remoteId === "string" && command.remoteId.length)) return null;
  return previous.commands;
}

async function collectCommands(client, endpoints, hub, assertActive = () => {}, previous) {
  assertActive();
  if (!isRMMaxEndpoint(hub)) throw new Error("The selected device is not an identified RM Max");
  const session = client.getSession();
  if (session.provider === "magic_home") return magicProfile(hub);
  const saved = previousCommandsForHub(previous, session, hub);
  const remotes = endpoints.filter(endpoint => endpoint.endpointId !== hub.endpointId && endpoint.gatewayId === hub.endpointId);
  if (remotes.length > 50) throw new Error("This hub has too many remotes for one import (maximum 50)");
  const results = new Array(remotes.length);
  let next = 0;
  let failure;
  let commandCount = 0;
  let commandBytes = 2;
  let unverifiedRemotes = 0;
  let retainedCommands = 0;
  let identityError;
  await Promise.all(Array.from({ length: Math.min(3, remotes.length) }, async () => {
    while (next < remotes.length) {
      if (failure) return;
      const index = next++;
      try {
        assertActive();
        const remote = remotes[index];
        let result;
        try {
          result = commandsForRemote(remote, await client.getRemote(remote.endpointId));
        } catch (error) {
          if (error?.code !== "INVALID_CLOUD_RESPONSE" || error.field !== "endpointId") throw error;
          // New imports can continue past an omitted ID. Existing configurations still need
          // verified saved data before substituting commands for a rejected response.
          if (!saved && (previous || error.reason !== "missing")) throw error;
          // Discard the unbound response. Only reuse codes previously imported for this discovered child.
          const commands = saved ? saved.filter(command => command.remoteId === remote.endpointId).map(command => ({ ...command })) : [];
          result = { commands, skipped: 0 };
          identityError = error;
          unverifiedRemotes++;
          retainedCommands += commands.length;
        }
        assertActive();
        commandCount += result.commands.length;
        commandBytes += Buffer.byteLength(JSON.stringify(result.commands));
        if (commandCount > 500 || commandBytes > 2 * 1024 * 1024) throw new Error("The saved command collection is too large (maximum 500 commands / 2 MiB)");
        results[index] = result;
      }
      catch (error) { failure = error; return; }
    }
  }));
  // Drain in-flight reads before releasing the device's operation lock.
  if (failure) throw failure;
  const commands = results.flatMap(result => result.commands);
  if (!commands.length && identityError) throw identityError;
  const labels = new Map();
  const usedLabels = new Set(commands.map(command => command.name));
  for (const command of commands) labels.set(command.name, (labels.get(command.name) || 0) + 1);
  for (const command of commands) {
    if (labels.get(command.name) < 2) continue;
    const base = command.name;
    const remoteTag = command.remoteId.length <= 64 ? command.remoteId : crypto.createHash("sha256").update(command.remoteId).digest("hex");
    let label = `${base} [${remoteTag}]`;
    // Reserve original labels too, so a user-supplied name cannot collide with a qualifier.
    let suffix = 0;
    while (usedLabels.has(label)) label = `${base} [${remoteTag}:${command.id}:${++suffix}]`;
    usedLabels.add(label);
    command.name = label;
  }
  if (commands.length > 500 || Buffer.byteLength(JSON.stringify(commands)) > 2 * 1024 * 1024) {
    throw new Error("The saved command collection is too large (maximum 500 commands / 2 MiB)");
  }
  return { commands, skipped: results.reduce((sum, result) => sum + result.skipped, 0), supported: true,
    unverifiedRemotes, retainedCommands };
}

function safeError(error) {
  // Never pass arbitrary network errors, URLs or response bodies to Homey's logs/UI.
  const pairingErrors = {
    PAIRING_CLOSED: "Pairing session expired or closed. Reopen pairing or Repair.",
    PAIRING_EXPIRED: "Pairing session expired. Request a new verification code or sign in again.",
    PAIRING_BUSY: "Another pairing request is still running. Wait a moment and try again.",
    RM_MAX_CLOUD_CREDENTIALS_REQUIRED: "BroadLink EU found this RM Max but did not provide the usable device credentials needed to send commands. If the RM Max was shared with you, try the account that originally set it up."
  };
  if (error && Object.prototype.hasOwnProperty.call(pairingErrors, error.code)) return pairingErrors[error.code];
  const responseTypes = ["ENDPOINT_UNREACHABLE", "NO_SUCH_ENDPOINT", "INVALID_REQ", "DEVICE_RESET", "INVALID_DIRECTIVE", "INVALID_ACCESSTOKEN", "INVALID_SIGNATURE", "INTERNAL_ERROR", "VALUE_OUT_OF_RANGE", "FUNCTION_NOT_SUPPORT", "UNDERSTAND_FAILURE", "SERVICE_UNAVAILABLE", "NETWOEK_TIME_OUT"];
  if (error?.code === "RM_CLOUD_RESPONSE" || (["AUTH_REQUIRED", "ENDPOINT_OFFLINE", "ENDPOINT_MISSING"].includes(error?.code) && responseTypes.includes(error?.errorType))) {
    const reasons = ["cloud_rejected", "response_shape", "error_response", "header_namespace", "header_name", "header_version", "message_binding", "endpoint_binding", "payload_shape", "payload_rejected", "ack_unrecognized"];
    const details = [`reason=${reasons.includes(error.reason) ? error.reason : "unclassified"}`];
    if (responseTypes.includes(error.errorType)) details.push(`errorType=${error.errorType}`);
    for (const field of ["remoteStatus", "deviceStatus"]) if (Number.isInteger(error[field]) && error[field] >= -2147483648 && error[field] <= 2147483647) details.push(`${field}=${error[field]}`);
    if (Number.isInteger(error.ackBytes) && error.ackBytes >= 0 && error.ackBytes <= 98304) details.push(`ackBytes=${error.ackBytes}`);
    return `Cloud command response rejected (${details.join(", ")}). ${error.code === "AUTH_REQUIRED" ? "Use Repair to authorize again. " : ""}No command was retried.`;
  }
  const emailErrors = {
    EMAIL_LOGIN_INPUT: "Enter a valid email address and verification code.",
    EMAIL_LOGIN_CLOSED: "Pairing session expired. Start again.",
    EMAIL_CODE_REQUIRED: "Request a verification code for this email address first.",
    EMAIL_CODE_EXPIRED: "The verification code expired. Request a new code.",
    EMAIL_CODE_INVALID: "The verification code is incorrect. Check the latest email and try again.",
    EMAIL_CODE_LIMIT: "Too many verification attempts. Request a new code after the resend limit."
  };
  if (error && Object.prototype.hasOwnProperty.call(emailErrors, error.code)) return emailErrors[error.code];
  if (error?.code === "EMAIL_SEND_LIMIT") return `Wait ${Number.isInteger(error.retryAfter) && error.retryAfter > 0 && error.retryAfter <= 600 ? error.retryAfter : 60} seconds before requesting another verification code.`;
  if (error && error.code === "AUTH_REQUIRED") {
    const details = [];
    if (Number.isInteger(error.httpStatus) && error.httpStatus >= 100 && error.httpStatus <= 599) details.push(`HTTP ${error.httpStatus}`);
    if (Number.isInteger(error.remoteStatus) && error.remoteStatus >= -2147483648 && error.remoteStatus <= 2147483647) details.push(`status ${error.remoteStatus}`);
    return `Cloud authorization expired or was rejected${details.length ? ` (${details.join(", ")})` : ""}. Sign in again or use Repair for an existing device.`;
  }
  if (error && error.code === "TIMEOUT") return "Request timed out. No command was retried.";
  if (["ENOTFOUND", "EAI_AGAIN"].includes(error?.code)) return `Cloud server DNS lookup failed (${error.code}). Check Homey's DNS or filtering settings.`;
  if (["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"].includes(error?.code)) return `Cloud connection failed (${error.code}). Check Homey's Internet access, firewall and cloud service availability.`;
  if (["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID"].includes(error?.code)) return `Cloud TLS certificate validation failed (${error.code}). Check Homey's clock and HTTPS filtering.`;
  if (error?.code === "INVALID_CLOUD_RESPONSE") {
    if (error.field === "endpointId" && ["missing", "mismatch", "invalid"].includes(error.reason)) {
      return `The BroadLink EU command response could not be matched to the requested remote (endpointId: ${error.reason}).`;
    }
    if (["endpointId", "irData", "channelList", "ircodeDesc", "codeList"].includes(error.field)) {
      return `BroadLink EU returned unexpected saved-command data (${error.field}).`;
    }
    return "The cloud returned an unexpected response. This does not establish a password or network problem.";
  }
  if (error && Number.isInteger(error.deviceError)) return `Local request rejected (device error ${error.deviceError}).`;
  if (error && Number.isInteger(error.httpStatus)) return `Cloud request failed (HTTP ${error.httpStatus}).`;
  if (error && Number.isInteger(error.remoteStatus)) return `Cloud request rejected (status ${error.remoteStatus}).`;
  return "The request failed. Check the selected app/account, Internet connection and device availability.";
}

module.exports = { clientFor, credentialFingerprint, deviceId, inventorySummary, magicEndpointDiagnostics, collectCommands, commandsForRemote, safeError, clone };
