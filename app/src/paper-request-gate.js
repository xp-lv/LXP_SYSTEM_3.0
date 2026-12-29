/**
 * paper-request-gate.js · 前端异步请求序号闸门
 * ------------------------------------------------------------
 * 用于列表 / 侧栏 / 阅读器会话：旧请求返回时 isCurrent(seq) 为 false，
 * 调用方据此丢弃旧响应，避免覆盖新状态或把旧论文数据写进新论文布局。
 */
export function createRequestGate() {
  var seq = 0;
  return {
    next: function () { seq++; return seq; },
    current: function () { return seq; },
    invalidate: function () { seq++; return seq; },
    isCurrent: function (token) { return token === seq; },
  };
}
