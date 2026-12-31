/**
 * lib/data-collect.js — 数据采集 · 手套采集时长 / 采集人员（2026-12-31）
 *
 * 业务口径：
 *   · glove_duration 一行 = 一条手套采集时长记录；列顺序与前端/导出一致：
 *     姓名、手机号码、主机、相机、旧手套、新手套、录制总时长、有效时长、备注。
 *   · 录制总时长 / 有效时长按「分钟」存整数（record_minutes / effective_minutes），
 *     展示与导出统一格式化为「X小时Y分钟」（0 分钟显示「0分钟」，未填显示空）。
 *   · collector_person 保存采集人员名单（姓名、手机号码、创建时间）；
 *     手套记录填姓名时可从此名单自动带出手机号。
 *   · 两张表都按 user_id 隔离（员工录入时记所属主体账号），与 scene_item 一致。
 */
const db = require('../db');

const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const uid = (v) => Number(v) || 0;

const GLOVE_STR_FIELDS = [
  ['name', 128], ['phone', 64], ['host', 64], ['camera', 64],
  ['old_glove', 64], ['new_glove', 64], ['remark', 512],
];
const GLOVE_MIN_FIELDS = ['record_minutes', 'effective_minutes'];
const COLLECTOR_FIELDS = [['name', 128], ['phone', 64]];

/** 分钟文本 → 非负整数或 null；非法返回 null 并带 err */
function parseMinutes(v) {
  if (v === null || v === undefined || String(v).trim() === '') return { ok: true, value: null };
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) return { ok: false, error: '时长请填写非负整数分钟（如 166 表示 2小时46分钟）' };
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > 100000) return { ok: false, error: '时长数值超出范围' };
  return { ok: true, value: n };
}

/** 分钟整数 → 「X小时Y分钟」 */
function formatMinutes(v) {
  if (v === null || v === undefined || v === '') return '';
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return '';
  const m = Math.floor(n);
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h > 0 && r > 0) return `${h}小时${r}分钟`;
  if (h > 0) return `${h}小时`;
  return `${r}分钟`;
}

function gloveView(r) {
  return {
    id: Number(r.id),
    name: r.name || '', phone: r.phone || '', host: r.host || '', camera: r.camera || '',
    old_glove: r.old_glove || '', new_glove: r.new_glove || '', remark: r.remark || '',
    record_minutes: r.record_minutes == null ? null : Number(r.record_minutes),
    effective_minutes: r.effective_minutes == null ? null : Number(r.effective_minutes),
    recordText: formatMinutes(r.record_minutes),
    effectiveText: formatMinutes(r.effective_minutes),
    created_by: r.created_by || '', created_at: r.created_at, updated_at: r.updated_at,
  };
}

function collectorView(r) {
  return {
    id: Number(r.id),
    name: r.name || '', phone: r.phone || '',
    created_by: r.created_by || '', created_at: r.created_at,
  };
}

function gloveSets(body) {
  const sets = {};
  const b = body || {};
  for (const [k, n] of GLOVE_STR_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(b, k)) sets[k] = str(b[k], n);
  }
  for (const k of GLOVE_MIN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(b, k)) {
      const p = parseMinutes(b[k]);
      if (!p.ok) return p;
      sets[k] = p.value;
    }
  }
  return { ok: true, sets };
}

function collectorSets(body) {
  const sets = {};
  const b = body || {};
  for (const [k, n] of COLLECTOR_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(b, k)) sets[k] = str(b[k], n);
  }
  return { ok: true, sets };
}

// ── 手套采集时长 CRUD ─────────────────────────────────────────────────────

async function listGloves({ userId, keyword = '', page = 1, size = 50 } = {}) {
  const u = uid(userId);
  const kw = str(keyword, 100);
  const where = ['user_id = ?'];
  const args = [u];
  if (kw) {
    where.push('(name LIKE ? OR phone LIKE ? OR host LIKE ? OR camera LIKE ? OR old_glove LIKE ? OR new_glove LIKE ? OR remark LIKE ?)');
    const like = '%' + kw + '%';
    args.push(like, like, like, like, like, like, like);
  }
  const w = where.join(' AND ');
  const lim = Math.min(500, Math.max(1, Number(size) || 50));
  const off = Math.max(0, ((Number(page) || 1) - 1) * lim);
  const [rows, cnt] = await Promise.all([
    db.query(`SELECT * FROM glove_duration WHERE ${w} ORDER BY id DESC LIMIT ? OFFSET ?`, [...args, lim, off]),
    db.query(`SELECT COUNT(*) AS n FROM glove_duration WHERE ${w}`, args),
  ]);
  return { ok: true, rows: rows.map(gloveView), total: Number(cnt[0] && cnt[0].n) || 0 };
}

async function createGlove({ userId, body, operator } = {}) {
  const parsed = gloveSets(body);
  if (!parsed.ok) return parsed;
  const sets = parsed.sets;
  if (!sets.name) return { ok: false, error: '请填写姓名' };
  const cols = ['user_id', ...Object.keys(sets), 'created_by'];
  const vals = [uid(userId), ...Object.keys(sets).map((k) => sets[k]), str(operator, 64) || null];
  const r = await db.exec(
    `INSERT INTO glove_duration (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
  return { ok: true, id: Number(r.insertId) };
}

async function updateGlove({ userId, id, body, operator } = {}) {
  const parsed = gloveSets(body);
  if (!parsed.ok) return parsed;
  const keys = Object.keys(parsed.sets);
  if (!keys.length && !operator) return { ok: false, error: '没有要更新的内容' };
  const assigns = keys.map((k) => `\`${k}\` = ?`);
  const vals = keys.map((k) => parsed.sets[k]);
  assigns.push('updated_at = NOW()');
  const r = await db.exec(
    `UPDATE glove_duration SET ${assigns.join(',')} WHERE id = ? AND user_id = ?`, [...vals, uid(id), uid(userId)]);
  return { ok: Number(r.affectedRows) > 0 };
}

async function deleteGlove({ userId, id } = {}) {
  const r = await db.exec('DELETE FROM glove_duration WHERE id = ? AND user_id = ?', [uid(id), uid(userId)]);
  return { ok: Number(r.affectedRows) > 0 };
}

async function exportGloves({ userId } = {}) {
  const rows = await db.query('SELECT * FROM glove_duration WHERE user_id = ? ORDER BY id ASC', [uid(userId)]);
  return {
    header: ['姓名', '手机号码', '主机', '相机', '旧手套', '新手套', '录制总时长', '有效时长', '备注'],
    rows: rows.map((r) => [r.name, r.phone, r.host, r.camera, r.old_glove, r.new_glove,
      formatMinutes(r.record_minutes), formatMinutes(r.effective_minutes), r.remark]),
  };
}

// ── 采集人员 CRUD ─────────────────────────────────────────────────────────

async function listCollectors({ userId, keyword = '' } = {}) {
  const u = uid(userId);
  const kw = str(keyword, 100);
  const where = ['user_id = ?'];
  const args = [u];
  if (kw) {
    where.push('(name LIKE ? OR phone LIKE ?)');
    const like = '%' + kw + '%';
    args.push(like, like);
  }
  const rows = await db.query(
    `SELECT * FROM collector_person WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 500`, args);
  return { ok: true, rows: rows.map(collectorView), total: rows.length };
}

async function createCollector({ userId, body, operator } = {}) {
  const parsed = collectorSets(body);
  if (!parsed.ok) return parsed;
  const sets = parsed.sets;
  if (!sets.name) return { ok: false, error: '请填写姓名' };
  const cols = ['user_id', ...Object.keys(sets), 'created_by'];
  const vals = [uid(userId), ...Object.keys(sets).map((k) => sets[k]), str(operator, 64) || null];
  const r = await db.exec(
    `INSERT INTO collector_person (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
  return { ok: true, id: Number(r.insertId) };
}

async function updateCollector({ userId, id, body, operator } = {}) {
  const parsed = collectorSets(body);
  if (!parsed.ok) return parsed;
  const keys = Object.keys(parsed.sets);
  if (!keys.length && !operator) return { ok: false, error: '没有要更新的内容' };
  const assigns = keys.map((k) => `\`${k}\` = ?`);
  const vals = keys.map((k) => parsed.sets[k]);
  const r = await db.exec(
    `UPDATE collector_person SET ${assigns.join(',')} WHERE id = ? AND user_id = ?`, [...vals, uid(id), uid(userId)]);
  return { ok: Number(r.affectedRows) > 0 };
}

async function deleteCollector({ userId, id } = {}) {
  const r = await db.exec('DELETE FROM collector_person WHERE id = ? AND user_id = ?', [uid(id), uid(userId)]);
  return { ok: Number(r.affectedRows) > 0 };
}

async function exportCollectors({ userId } = {}) {
  const rows = await db.query('SELECT name, phone, created_at FROM collector_person WHERE user_id = ? ORDER BY id ASC', [uid(userId)]);
  return {
    header: ['姓名', '手机号码', '创建时间'],
    rows: rows.map((r) => [r.name, r.phone, r.created_at]),
  };
}

module.exports = {
  parseMinutes, formatMinutes,
  listGloves, createGlove, updateGlove, deleteGlove, exportGloves,
  listCollectors, createCollector, updateCollector, deleteCollector, exportCollectors,
};
