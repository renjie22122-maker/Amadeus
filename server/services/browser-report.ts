import type { LayoutSummary } from './browser-qa.js';
import { createHash } from 'node:crypto';
import { attachmentMediaType } from './attachment-media.js';

const escape = (value: unknown) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

function result(passed: boolean) {
  return passed ? '<b>通过</b>' : '<b class="fail">未通过</b>';
}
const terms: Record<string, string> = {
  visible: '可见',
  inViewport: '完整入屏',
  absent: '不存在',
  ambiguous: '匹配多项',
  hidden: '隐藏',
};
/** The page supplies pixels and measurements only. No active HTML, remote resources or raw selectors. */
export function renderBrowserReport(summary: LayoutSummary, snapshots: string[], runId: string) {
  if (
    !summary.results.length ||
    summary.results.length > 6 ||
    (snapshots.length && snapshots.length !== summary.results.length)
  )
    throw Error('Invalid report');
  const diagnostic = summary.diagnostics;
  const cards = summary.results
    .map((r, i) => {
      const image = snapshots[i];
      if (image !== undefined) {
        if (
          typeof image !== 'string' ||
          image.length > 8500000 ||
          !/^[a-zA-Z0-9+/]+={0,2}$/.test(image)
        )
          throw Error('Invalid JPEG');
        const bytes = Buffer.from(image, 'base64');
        if (
          attachmentMediaType(bytes) !== 'image/jpeg' ||
          createHash('sha256').update(bytes).digest('hex') !== r.sha256
        )
          throw Error('Image mismatch');
      }
      const rows = r.checks
        .map(
          (item, k) =>
            '<tr><td>' +
            String(k + 1) +
            '</td><td>' +
            escape(terms[item.state]) +
            '</td><td>' +
            escape(terms[item.observed]) +
            '</td><td>' +
            result(item.passed) +
            '</td></tr>',
        )
        .join('');
      return (
        '<article><h2>' +
        escape(r.width) +
        ' × ' +
        escape(r.height) +
        ' ' +
        result(r.passed) +
        '</h2><p>页面横向溢出 ' +
        escape(r.overflowPx) +
        ' px</p>' +
        (rows
          ? '<table><thead><tr><th>序号</th><th>期望</th><th>实测</th><th>结论</th></tr></thead><tbody>' +
            rows +
            '</tbody></table>'
          : '') +
        (image
          ? '<img alt="视口 ' +
            String(i + 1) +
            ' 截图" src="data:image/jpeg;base64,' +
            image +
            '"><details><summary>截图 SHA-256</summary><code>' +
            escape(r.sha256) +
            '</code></details>'
          : '') +
        '</article>'
      );
    })
    .join('');
  const passed = summary.results.filter((r) => r.passed).length;
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
 <meta name="viewport" content="width=device-width, initial-scale=1"><title>浏览器布局验收</title>
 <style>*{box-sizing:border-box}body{font:16px/1.65 system-ui,sans-serif;color:#17253c;background:#f0f4f9;margin:auto;max-width:1350px;padding:clamp(14px,4vw,46px);overflow-wrap:anywhere}
 h1,h2,p{margin:0 0 .6em}h1{font-size:1.65rem}h2{font-size:1.16rem}small,p,footer{color:#425675}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(330px,100%),1fr));gap:16px;margin:1.4rem 0}
 article{padding:18px;border-radius:14px;border:1px solid #d2dbe6;background:#fff;min-width:0}
 b{background:#d7f5e7;color:#086249;border-radius:.5em;padding:.2em .5em;font-size:.86em}.fail{background:#fde5e5;color:#923132}
 table{border-collapse:collapse;width:100%;font-size:.87rem}td,th{padding:6px 2px;text-align:left;border-bottom:1px solid #d2dbe6}
 img{max-width:100%;height:auto;border-radius:8px;border:1px solid #d2dbe6;margin-top:14px}
 details{font-size:.8rem}footer{font-size:.9rem}@media print{article{break-inside:avoid}}</style>
 <header><small>AMADEUS · 浏览器标签页 ${escape(summary.tabId)} · ${escape(summary.generatedAt)}</small>
 <h1>布局验收 · ${passed} / ${summary.results.length} 通过</h1>
 <p>允许横向溢出 ${escape(summary.maxOverflowPx)} px。断言序号与本轮工具参数的顺序一致。按视口检查布局，未模拟真实设备、网络环境或触摸输入。截图可能缩小显示，校验值对应报告内的图像。</p></header>
 <main>${cards}</main><footer>
 载入页面以来的诊断计数 · 脚本异常 ${escape(diagnostic.pageErrors)} · 控制台错误 ${escape(diagnostic.consoleErrors)} · 警告 ${escape(diagnostic.warnings)} · 请求失败 ${escape(diagnostic.requestFailures)} · HTTP 4xx / 5xx ${escape(diagnostic.http4xx)} / ${escape(diagnostic.http5xx)}
 <p>诊断仅供排查。只有页面横向溢出和指定断言参与验收。可见性不证明可点击、未被覆盖或业务成功。</p>
 轮次 <code>${escape(runId)}</code></footer></html>`;
}
