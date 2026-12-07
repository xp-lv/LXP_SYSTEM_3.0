/* lxp-system · 启动看门狗
   ---------------------------------------------------------------
   作为外置的经典脚本最先执行（页面不允许内联脚本：见 server.js 设置的 CSP）。
   1) 收集模块装配期间的错误（console.error/warn、window error、未处理的 Promise 拒绝）；
   2) 5 秒内入口模块没有完成装配（window.__BOOT_OK）就把收集到的错误显示到页面上。
   只有收集和展示，不参与业务逻辑。 */
window.__errs = [];
(function () {
  var oe = console.error, ow = console.warn;
  console.error = function () { window.__errs.push('E:' + [].join.call(arguments, ' ').slice(0, 300)); oe.apply(console, arguments); };
  console.warn = function () { window.__errs.push('W:' + [].join.call(arguments, ' ').slice(0, 300)); ow.apply(console, arguments); };
  window.addEventListener('error', function (e) { window.__errs.push('ERR: ' + e.message); });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    window.__errs.push('REJECT: ' + (r && r.message ? r.message : String(r)));
  });
  window.addEventListener('securitypolicyviolation', function (e) {
    window.__errs.push('CSP: ' + e.violatedDirective + ' 拦下了 ' + e.blockedURI + (e.sourceFile ? ' @ ' + e.sourceFile + ':' + e.lineNumber : ''));
  });
  setTimeout(function () {
    if (window.__BOOT_OK) return;
    var pre = document.createElement('pre');
    pre.style.cssText = 'color:#f88;padding:30px;white-space:pre-wrap';
    pre.textContent = '模块装配失败：\n' + (window.__errs.join('\n') || '（无错误信息；请确认通过 http:// 访问而非 file:// 打开）');
    document.body.appendChild(pre);
  }, 5000);
})();
