/**
 * electron/agent/tax-invoice.js — 「税务局发票自动拉取」的助手端执行内核（2026-12-04）
 *
 * 链路：看板点「助手拉取发票」→ 服务器按「最后一张发票往前重叠 1 天 ~ 今天」算好日期
 *   → 下发 tax_fetch → 本机弹税务局窗口（persist:tax 分区）→ **用户手动登录** →
 *   脚本尝试自动进入「税务数字账户 → 发票查询统计」、填开票日期、查询、导出 Excel →
 *   捕获下载 → 回传服务器 /api/agent/upload-invoices（设备令牌鉴权）→ 复用
 *   importInvoiceUpload 入库（销方自动匹配 / 去重，与手动「导入发票」同一套）。
 *
 * 设计原则（⚠ 税务局页面结构没有服务器可直连的 API，只能靠页面操作）：
 *   1. 登录这一步**永远交给人**：账号密码/短信/滑块只在本机窗口里出现，助手不读不存；
 *   2. 导航/填日期/查询/导出采用**多策略兜底**（文本匹配 + shadow DOM 穿透 + 多种日期输入
 *      控件），任何一步点不中不会直接失败，而是提示用户手动接管；
 *   3. **下载钩子从开窗那一刻起全程挂着**：哪怕脚本一步都没点中，只要用户手动完成了
 *      查询导出、浏览器触发了 xlsx/xls 下载，文件照样会被捕获并自动回传入库 ——
 *      这是本内核最重要的兜底，保证「半自动」也能交付完整价值；
 *   4. 页面选择器基于电子税务局通用布局推断，**尚未在真机逐一实测**；若某步日志提示
 *      「未找到 XX 按钮，请在窗口手动完成」，就是选择器与实际页面不符的信号，
 *      按日志里回读到的页面文本校准本文件顶部的候选文本即可，不必推翻整条链路。
 */
const path = require('path');
const fs = require('fs');
const { app, session } = require('electron');
const siteFrame = require('../ui/site-frame');

const PARTITION = 'persist:tax';
// ⚠ 入口更正（2026-12-04 实测）：原来用的 https://etax.chinatax.gov.cn/ 是「自然人电子税务局」
//   （个人所得税口径），而且挂瑞数反爬——Electron 窗口打开后只有空 body（title 只剩域名），
//   用户浏览器能开是因为有完整指纹/Cookie，助手复现不出来。企业发票要走「全国统一规范电子税务局」，
//   各省独立域名；本项目客户在广东，固定用广东入口（实测 Electron 可正常渲染，无需反爬绕过）。
const ETAX_URL = 'https://etax.guangdong.chinatax.gov.cn:8443/';
// 备选入口（广东入口临时不可达时按顺序尝试；都是 chinatax.gov.cn 域，isTax 白名单内）
const ETAX_FALLBACKS = [
  'https://etax.guangdong.chinatax.gov.cn/xxmh/',
  'https://guangdong.chinatax.gov.cn/gdsw/index.shtml',
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let win = null;

/** 允许停留的域名：国家税务总局及各省电子税务局（*.chinatax.gov.cn），
 *  另放行 gov.cn 统一身份认证跳转；不放行其它站点，防钓鱼。 */
function isTax(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'chinatax.gov.cn' || /\.chinatax\.gov\.cn$/.test(h) || /\.gov\.cn$/.test(h);
  } catch (e) { return false; }
}

/** 注入页面的通用助手：穿透 shadow DOM 查找可见元素、按文本点击、填日期。
 *  ⚠ 必须返回可结构化克隆的值，所以整体包 IIFE 返回字符串。 */
const PAGE_HELPERS = `(function () {
  window.__tax = {
    deepAll(root) {
      root = root || document;
      var out = [], stack = [root];
      while (stack.length) {
        var r = stack.pop();
        var els; try { els = r.querySelectorAll('*'); } catch (e) { continue; }
        for (var i = 0; i < els.length; i++) {
          out.push(els[i]);
          if (els[i].shadowRoot) stack.push(els[i].shadowRoot);
        }
      }
      return out;
    },
    visible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    },
    text(el) {
      try { return ((el.innerText === undefined ? el.textContent : el.innerText) || '').trim(); }
      catch (e) { return ''; }
    },
    // 按候选文本找可见元素（支持"包含"匹配，避免按钮带空格/图标导致精确匹配落空）
    byTexts(txts, onlyVisible) {
      var hits = [];
      var els = this.deepAll();
      for (var i = 0; i < els.length; i++) {
        var e = els[i];
        var t = this.text(e);
        if (!t || t.length > 40) continue;
        for (var j = 0; j < txts.length; j++) {
          if (t === txts[j] || t.replace(/\\s+/g, '') === txts[j].replace(/\\s+/g, '')) {
            if (onlyVisible !== false && !this.visible(e)) continue;
            hits.push({ el: e, text: t, idx: j });
            break;
          }
        }
      }
      // 优先"最深层"元素（避免点到包着按钮的大容器）
      hits.sort(function (a, b) { return a.text.length - b.text.length; });
      return hits;
    },
    clickTexts(txts) {
      var hits = this.byTexts(txts, true);
      if (!hits.length) hits = this.byTexts(txts, false);
      for (var i = 0; i < hits.length; i++) {
        try { hits[i].el.click(); return 'clicked:' + hits[i].text; } catch (e) {}
      }
      return 'not-found';
    },
    // 页面上是否出现任一候选文本（判登录成功 / 页面就绪）
    hasAny(txts) {
      var hits = this.byTexts(txts, true);
      return hits.length ? hits[0].text : '';
    },
    // 日期输入框候选：type=date / placeholder|title|aria-label 含日期关键词
    dateInputs() {
      var els = this.deepAll().filter(function (e) {
        return e.tagName === 'INPUT' && window.__tax.visible(e);
      });
      return els.filter(function (e) {
        var t = (e.type || '').toLowerCase();
        var label = (e.placeholder || '') + ' ' + (e.title || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.name || '');
        return t === 'date' || /日期|时间|开票|开始|结束|起|止|date|start|end|begin/i.test(label);
      });
    },
    // 用原生 setter 赋值并派发 input/change（兼容 Vue/React 受控组件）
    fillInput(el, value) {
      var proto = window.HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      return el.value;
    },
    // 把前两个日期输入框分别填成 start/end；回读实际值供校验
    fillDates(start, end) {
      var inputs = this.dateInputs();
      if (inputs.length < 2) return { ok: false, count: inputs.length };
      var a = this.fillInput(inputs[0], start);
      var b = this.fillInput(inputs[1], end);
      return { ok: true, count: inputs.length, startVal: a, endVal: b,
               labels: inputs.slice(0, 2).map(function (e) { return (e.placeholder || e.title || e.name || e.type || ''); }) };
    },
    // 结果表格是否出现（用于判断查询有数据）
    hasResult() {
      return this.hasAny(['发票号码', '数电发票号码', '发票代码', '开票日期', '销方名称', '购买方名称']);
    },
    // 当前页面可见文本摘要（失败时回报，便于校准选择器）
    snapshot() {
      var hits = this.deepAll().filter(function (e) { return window.__tax.visible(e) && window.__tax.text(e); });
      var seen = {}, out = [];
      for (var i = 0; i < hits.length && out.length < 40; i++) {
        var t = window.__tax.text(hits[i]);
        if (t.length > 24 || seen[t]) continue;
        seen[t] = 1; out.push(t);
      }
      return out.join(' | ');
    },
  };
  return 'injected';
})()`;

async function exec(wc, code, timeoutMs, tag) {
  return Promise.race([
    wc.executeJavaScript(code, true),
    new Promise((_, rej) => setTimeout(() => rej(new Error((tag || '页面脚本') + ' 超时')), timeoutMs || 15000)),
  ]);
}

async function inject(wc) { return exec(wc, PAGE_HELPERS, 10000, '注入助手').catch(() => null); }

/** 挂下载捕获：从开窗起全程有效，用户手动导出触发下载也能接住。 */
function captureDownload(ses, downloadDir) {
  fs.mkdirSync(downloadDir, { recursive: true });
  const state = { resolve: null, path: null, name: null, got: [] };
  if (!ses.__taxDownloadHooked) {
    ses.__taxDownloadHooked = true;
    ses.on('will-download', (e, item) => {
      const name = item.getFilename() || ('tax-export-' + Date.now() + '.xlsx');
      const file = path.join(downloadDir, name.replace(/[\\/:*?"<>|]/g, '_'));
      item.setSavePath(file);
      state.path = file; state.name = name;
      item.once('done', (_ev, st) => {
        const ok = st === 'completed' && fs.existsSync(file) && fs.statSync(file).size > 0;
        state.got.push({ path: file, name, ok });
        if (state.resolve) { state.resolve({ path: file, name, ok }); state.resolve = null; }
      });
    });
  }
  return {
    armed() { return new Promise((resolve) => { state.resolve = resolve; }); },
    get last() { return state.path ? { path: state.path, name: state.name } : null; },
    takeAny() { return state.got.find((x) => x.ok) || null; },
  };
}

/** 打开/复用税务局窗口（可视，用户手动登录） */
async function openTaxWindow(api) {
  if (win && !win.isDestroyed()) { win.show(); return win; }
  const ses = session.fromPartition(PARTITION);
  win = siteFrame.create({
    show: true, width: 1200, height: 860, title: '电子税务局（发票拉取）',
    webPreferences: {
      partition: PARTITION,
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true,
      backgroundThrottling: false,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => ({ action: isTax(url) ? 'allow' : 'deny' }));
  win.webContents.on('will-navigate', (e, url) => { if (!isTax(url)) e.preventDefault(); });
  win.on('closed', () => { win = null; });
  api.log('已打开电子税务局（广东）窗口，请在窗口里手动登录（账号密码/短信/扫码都由你本人操作，助手不读取）');
  // 逐个尝试入口：拿到「有正文的页面」才算打开成功。瑞数/反爬返回空 body 时自动换下一个，
  // 不再让用户对着白屏干等 8 分钟（2026-12-04 etax.chinatax.gov.cn 就是这个坑）。
  for (const url of [ETAX_URL, ...ETAX_FALLBACKS]) {
    try { await Promise.race([win.webContents.loadURL(url), sleep(12000)]); }
    catch (e) { /* SPA 常见 did-finish-load 迟不触发，继续按页面内容判断 */ }
    await sleep(2500);
    const state = await exec(wc, `({url:location.href, len:document.body?document.body.innerText.length:0})`, 6000, '检查页面').catch(() => null);
    if (state && Number(state.len) > 30) {
      api.log(`✓ 页面已打开（${String(state.url).slice(0, 70)}）`);
      return win;
    }
    api.log(`⚠ 入口打开后是空白页（${url.slice(0, 60)}），自动尝试下一个入口…`);
  }
  api.log('⚠ 所有入口都未渲染出正文；窗口仍开着，请在地址栏手动输入你们税务局电子税务局网址，或把该网址发给我们加入候选');
  return win;
}

/** 等用户登录完成：以页面出现「我要办税/税务数字账户」等要素为准；每 15 秒回报一次。 */
async function waitForLogin(wc, api) {
  const LOGIN_MARKERS = ['我要办税', '税务数字账户', '我的待办', '自然人电子税务局', '用户登录'];
  const READY_MARKERS = ['我要办税', '税务数字账户', '我的待办', '账户中心', '发票业务'];
  const t0 = Date.now();
  const LIMIT = 8 * 60 * 1000;
  let lastTick = 0;
  for (;;) {
    if (api.isStopped()) throw new Error('已被停止');
    await inject(wc);
    const ready = await exec(wc, `window.__tax.hasAny(${JSON.stringify(READY_MARKERS)})`, 10000, '检查登录态').catch(() => '');
    if (ready) { api.log(`✓ 检测到已登录（页面出现「${ready}」）`); return true; }
    const url = wc.getURL() || '';
    const elapsed = Date.now() - t0;
    if (Date.now() - lastTick > 15000) {
      lastTick = Date.now();
      const snapshot = await exec(wc, `window.__tax.snapshot()`, 10000, '页面摘要').catch(() => '');
      api.log(`等待登录中…（${Math.round(elapsed / 1000)}s，当前 ${url.slice(0, 60)}${snapshot ? '，页面：' + snapshot.slice(0, 120) : ''}）`);
    }
    if (elapsed > LIMIT) throw new Error('等待手动登录超时（8 分钟）。请在税务局窗口里登录后重新发起');
    await sleep(2500);
  }
}

/** 尝试自动导航到发票查询统计页；点不中就请用户手动进。 */
async function navigateToInvoiceQuery(wc, api) {
  const ENTRY_SETS = [
    ['税务数字账户'],
    ['发票业务', '发票查询统计'],
    ['我要办税', '发票业务'],
  ];
  for (const set of ENTRY_SETS) {
    if (api.isStopped()) throw new Error('已被停止');
    await inject(wc);
    const r = await exec(wc, `window.__tax.clickTexts(${JSON.stringify(set)})`, 12000, '点导航').catch(() => 'not-found');
    if (String(r).startsWith('clicked:')) {
      api.log(`· 点击「${String(r).slice(8)}」进入发票查询入口`);
      await sleep(3500);
      // 若还有二级菜单，再点一次「发票查询统计/发票查询」
      await inject(wc);
      await exec(wc, `window.__tax.clickTexts(${JSON.stringify(['发票查询统计', '发票查询', '发票信息查询'])})`, 12000, '点二级菜单').catch(() => '');
      await sleep(2500);
      return true;
    }
  }
  api.log('⚠ 未自动找到发票查询入口，请在窗口里手动进入「税务数字账户 → 发票业务 → 发票查询统计」；脚本会继续尝试填日期和导出');
  return false;
}

/** 填开票日期（多策略：先试日期输入，失败则回报页面文本请用户手动填）。 */
async function fillDates(wc, dateStart, dateEnd, api) {
  await inject(wc);
  const r = await exec(wc, `window.__tax.fillDates(${JSON.stringify(dateStart)}, ${JSON.stringify(dateEnd)})`, 15000, '填日期').catch(() => ({ ok: false }));
  if (r && r.ok) {
    api.log(`· 已填开票日期 ${dateStart} ~ ${dateEnd}（回读：${r.startVal} ~ ${r.endVal}）`);
    if (r.startVal === dateStart && r.endVal === dateEnd) return true;
    api.log('⚠ 日期回读与目标不一致，可能页面格式不同；请手动确认后点查询');
    return false;
  }
  api.log(`⚠ 未找到可填的开票日期输入框（候选 ${r && r.count || 0} 个），请在窗口里手动选择 ${dateStart} ~ ${dateEnd}`);
  return false;
}

/** 点查询，等结果表格出现；点不中/无结果提示用户手动。 */
async function clickQuery(wc, api) {
  await inject(wc);
  const r = await exec(wc, `window.__tax.clickTexts(${JSON.stringify(['查询', '查 询', '搜索'])})`, 12000, '点查询').catch(() => 'not-found');
  if (String(r).startsWith('clicked:')) api.log(`· 点击「${String(r).slice(8)}」查询`);
  else api.log('⚠ 未找到「查询」按钮，请在窗口里手动点查询');
  // 无论脚本有没有点中，都给结果表格一点出现时间（用户手动点也覆盖了）
  for (let i = 0; i < 12; i++) {
    await sleep(2500);
    if (api.isStopped()) throw new Error('已被停止');
    await inject(wc);
    const hit = await exec(wc, `window.__tax.hasResult()`, 10000, '检查结果').catch(() => '');
    if (hit) { api.log(`· 检测到查询结果（出现「${hit}」列）`); return true; }
  }
  api.log('⚠ 未自动检测到查询结果；若窗口里已有数据，请直接手动点导出，下载会被自动捕获');
  return false;
}

/** 点导出（含可能的「导出 → Excel」二级菜单）；点不中请用户手动。 */
async function clickExport(wc, api) {
  await inject(wc);
  const r = await exec(wc, `window.__tax.clickTexts(${JSON.stringify(['导出', '导出发票', '批量导出'])})`, 12000, '点导出').catch(() => 'not-found');
  if (String(r).startsWith('clicked:')) api.log(`· 点击「${String(r).slice(8)}」导出`);
  else api.log('⚠ 未找到「导出」按钮，请在窗口里手动导出 Excel（下载会被自动捕获）');
  await sleep(1500);
  // 有些页面导出是下拉，需要再点 Excel / 导出Excel / 下载
  await inject(wc);
  await exec(wc, `window.__tax.clickTexts(${JSON.stringify(['Excel', '导出Excel', '导出 Excel', 'xlsx', '下载'])})`, 12000, '点导出格式').catch(() => '');
}

/** 下载完成后回传服务器触发入库 */
async function finishUpload(dlResult, m, api, ctx) {
  const stat = fs.statSync(dlResult.path);
  api.log(`下载完成：「${dlResult.name}」（${Math.round(stat.size / 1024)} KB），回传服务器入库…`);
  const url = (ctx.serverUrl || '').replace(/\/+$/, '') + '/api/agent/upload-invoices'
    + '?taskId=' + encodeURIComponent(m.taskId) + '&name=' + encodeURIComponent(dlResult.name);
  const buf = fs.readFileSync(dlResult.path);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-device-token': ctx.deviceToken || '' },
    body: buf,
  });
  let body = null;
  try { body = await res.json(); } catch (e) { /* 非 JSON */ }
  if (res.status !== 200 || !body || !body.ok) {
    throw new Error('文件回传/入库失败：' + ((body && body.error) || ('HTTP ' + res.status)));
  }
  const imp = body.import || {};
  api.log(`✓ 服务器入库完成：新写入 ${imp.inserted != null ? imp.inserted : '?'} 张，更新 ${imp.updated != null ? imp.updated : '?'} 张`);
}

/** 主流程：m = { taskId, dateStart, dateEnd }，api = { log, isStopped }，ctx = { serverUrl, deviceToken } */
async function runFetch(m, api, ctx) {
  const dateStart = String(m.dateStart || '');
  const dateEnd = String(m.dateEnd || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStart) || !/^\d{4}-\d{2}-\d{2}$/.test(dateEnd)) {
    throw new Error('日期参数无效（需 YYYY-MM-DD）');
  }
  api.log(`开始拉取税务局发票：开票日期 ${dateStart} ~ ${dateEnd}`);
  const win = await openTaxWindow(api);
  const wc = win.webContents;
  const ses = session.fromPartition(PARTITION);
  const downloadDir = path.join(app.getPath('userData'), 'tax-exports');
  const dl = captureDownload(ses, downloadDir);
  const armed = dl.armed();               // 全程挂着：用户手动导出也能接住

  try {
    await waitForLogin(wc, api);
    await navigateToInvoiceQuery(wc, api);
    await fillDates(wc, dateStart, dateEnd, api);
    await clickQuery(wc, api);
    await clickExport(wc, api);
  } catch (e) {
    if (String(e.message || '').includes('已被停止')) throw e;
    api.log(`⚠ 自动步骤中断（${e.message}）；窗口仍开着，你可以手动完成导出，下载照样会被捕获`);
  }

  api.log('等待 Excel 下载（脚本自动导出或你手动导出都可以；最长 8 分钟）…');
  let result = await Promise.race([
    armed,
    sleep(8 * 60 * 1000).then(() => null),
  ]);
  if (!result || !result.ok) result = dl.takeAny();      // 兜底：期间已完成的其它下载
  if (!result || !result.ok) {
    throw new Error('未捕获到税务局导出的 Excel。请在窗口里完成查询并点导出（下载到任意位置均可被捕获），或手动下载后用「导入发票」上传');
  }
  return finishUpload(result, m, api, ctx);
}

/** 当前税务局窗口（退出登录时关掉用），没有返回 null */
function peekWindow() { return (win && !win.isDestroyed()) ? win : null; }

module.exports = { runFetch, peekWindow, PARTITION, isTax };
