/*!
 * crew.js —— 班组工时复核的统一入口（兼容别名）。
 * 核心引擎见 ./crew-review.js，确定性当日数据与 3M 带生成见 ./crew-data.js；
 * HTTP 挂载见 ./crew-api.js，浏览器视图见 ./crew-ui.js。
 */
'use strict';

const Review = require('./crew-review.js');
const CrewData = require('./crew-data.js');

module.exports = Object.assign({}, Review, {
  CrewData,
  buildCrewDay: CrewData.buildCrewDay,
  buildDefaultCrewDay: CrewData.buildDefaultCrewDay,
  datasetView: CrewData.datasetView,
  GROUPS: CrewData.GROUPS,
  DATA_CONSTANTS: CrewData.constants
});
