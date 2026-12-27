/* Plan Template Selector (binds window.WORKBENCH_DATA from window.WORKBENCH_PLANS)
 * Priority: URL ?plan=<id> -> "custom" (if src/plans/custom.js is loaded) -> "route-b-140h"
 */
(function (global) {
  "use strict";

  var plans = global.WORKBENCH_PLANS || {};
  var requested = "";
  try {
    if (global.location && global.location.search) {
      var m = global.location.search.match(/[?&]plan=([A-Za-z0-9_-]+)/);
      if (m) requested = m[1];
    }
  } catch (e) {}

  var selected =
    (requested && plans[requested]) ||
    plans["custom"] ||
    plans["route-b-140h"];

  if (!selected) {
    throw new Error("未加载任何规划模板，请确认已引入 ./src/plans/route-b-140h.js");
  }

  global.WORKBENCH_DATA = selected;
})(window);
