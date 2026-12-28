/* Developer Compatibility Example (PlanV1 Pure Data vs Legacy Script)
 *
 * 普通用户不再需要复制或手改 JS 文件：
 * 直接打开工作台，把你的任务清单逐行粘贴进去，或导入 `.plan.json` 模板即可开始学习。
 *
 * 下面是 PlanV1 纯数据模板示例（可保存为 `.plan.json` 后在工作台导入）：
 * {
 *   "kind": "study-plan",
 *   "schemaVersion": 1,
 *   "mode": "generic",
 *   "title": "期末复习",
 *   "start": "2028-02-26",
 *   "end": "2028-03-04",
 *   "targetMinutes": 600,
 *   "tracks": [
 *     { "id": "c1", "name": "高数", "targetMinutes": 360, "color": "#68b0b8" },
 *     { "id": "c2", "name": "英语", "targetMinutes": 240, "color": "#7ba372" }
 *   ],
 *   "tasks": [
 *     { "id": "t1", "title": "重做积分错题", "trackId": "c1", "required": true },
 *     { "id": "t2", "title": "阅读一篇真题", "trackId": "c2", "due": "2028-02-29" }
 *   ]
 * }
 *
 * 历史开发者兼容：若本机已有旧版 `src/plans/custom.js` 并在 `index.html` 中位于 `./src/data.js` 之前，
 * 工作台启动探测时仍会兼容识别并保留原归属，不会覆盖或重写旧文件。
 */
(function (global) {
  "use strict";
  global.WORKBENCH_PLANS = global.WORKBENCH_PLANS || {};
})(window);
