'use strict';

const fallback = require('./manifest.json').contributes.settings.find(s => s.key === 'toolReportMultiplier').default;
function toolReportMultiplier(value = fallback) {
  if (!Number.isFinite(value) || value <= 0) throw new Error('工具汇报系数必须大于 0。');
  return value;
}
module.exports = { toolReportMultiplier };
