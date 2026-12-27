/* Custom Plan Template Example (copy to src/plans/custom.js to override the default plan)
 * Step 1: Copy this file to src/plans/custom.js (already listed in .gitignore).
 * Step 2: Edit meta / tracks / weeks / exams to match your own schedule.
 * Step 3: Add <script defer src="./src/plans/custom.js"></script> in index.html right before ./src/data.js.
 */
(function (global) {
  "use strict";

  var base = (global.WORKBENCH_PLANS && global.WORKBENCH_PLANS["route-b-140h"]) || null;
  if (!base) return;

  // Deep-clone the built-in template and override only what you need:
  var custom = JSON.parse(JSON.stringify(base));
  custom.meta.templateId = "custom";
  custom.meta.title = "我的 2027 寒假执行工作台（自定义模板）";
  custom.meta.version = "自定义路线（140h）";
  custom.meta.planSource = "基于 src/plans/custom.js 自定义";

  // Example: tweak track names/targets or week tasks here while keeping plannedHours == sum(trackPlan)
  // custom.tracks[0].name = "算法/嵌入式主线";

  global.WORKBENCH_PLANS["custom"] = custom;
})(window);
