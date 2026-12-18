"use strict";

/**
 * Display order of stored IR/RF command names.
 * The saved order is learn order (new commands are appended) unless commands were moved in the app settings.
 * Only the display changes; the stored order and Flow cards are not affected.
 * settings/js/settings.js keeps a browser copy of sortCommandNames(); keep both in step.
 */

// Device settings that only change which commands are shown in the RcCmd fields.
const RC_CMD_VIEW_KEYS = ["RcCmdOffset", "RcCmdPage", "RcCmdSort"];

function compareNames(a, b) {
  const first = String(a);
  const second = String(b);
  return first.localeCompare(second, undefined, { numeric: true, sensitivity: "base" }) || (first < second ? -1 : first > second ? 1 : 0);
}

/**
 * @param names  command names in saved order
 * @param mode   "stored" (default), "newest", "az" or "za"
 * @return a new array; unknown modes keep the saved order
 */
function sortCommandNames(names, mode) {
  const list = Array.isArray(names) ? names.slice() : [];
  if (mode === "newest") return list.reverse();
  if (mode === "az") return list.sort(compareNames);
  if (mode === "za") return list.sort((a, b) => compareNames(b, a));
  return list;
}

module.exports = { RC_CMD_VIEW_KEYS, sortCommandNames };
