"use strict";

const dgram = require("dgram");

// Some firmware leaves Wi-Fi after about three minutes without its cloud. Local command 0x01 resets
// that watchdog. Newer firmware ignores every length except 56 bytes, which adds a UTC timestamp.
// https://github.com/mjg59/python-broadlink/issues/458 and /641
const PROFILES = {
  rm3: { timestamp: false, interval: 60000 },
  rm4: { timestamp: true, interval: 15000 },
};

function buildPacket(profile, deviceType, now = new Date()) {
  if (!profile.timestamp) {
    const packet = Buffer.alloc(0x30);
    packet[0x26] = 1;
    return packet;
  }
  const packet = Buffer.alloc(0x38);
  Buffer.from("5aa5aa555aa5aa55", "hex").copy(packet);
  packet.writeUInt16LE(deviceType, 0x24);
  packet.writeUInt16LE(1, 0x26);
  packet.writeUInt16LE(now.getUTCFullYear(), 0x30);
  packet[0x32] = now.getUTCSeconds();
  packet[0x33] = now.getUTCMinutes();
  packet[0x34] = now.getUTCHours();
  packet[0x35] = now.getUTCDay(); // Sunday = 0
  packet[0x36] = now.getUTCDate();
  packet[0x37] = now.getUTCMonth() + 1;
  packet.writeUInt16LE(packet.reduce((sum, byte) => sum + byte, 0xbeaf) & 0xffff, 0x20);
  return packet;
}

/** Send once on a separate socket. The device does not confirm this message, so no reply is awaited. */
function sendKeepAlive(profile, deviceType, ipAddress) {
  return new Promise((resolve, reject) => {
    const packet = buildPacket(profile, deviceType);
    const socket = dgram.createSocket("udp4");
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch (_) { /* Send may have failed before binding. */ }
      if (error) reject(error); else resolve();
    };
    socket.on("error", finish);
    try { socket.send(packet, 80, ipAddress, finish); } catch (error) { finish(error); }
  });
}

module.exports = { PROFILES, buildPacket, sendKeepAlive };
