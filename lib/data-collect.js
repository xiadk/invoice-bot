/**
 * lib/data-collect.js — 数据采集 · 手套采集时长 / 采集人员（2026-12-31）
 *
 * 业务口径：
 *   · glove_duration 一行 = 一条手套采集时长记录；列顺序与前端/导出一致：
 *     姓名、手机号码、主机、相机、旧手套、新手套、录制总时长、有效时长、备注。
 *   · 录制总时长 / 有效时长按「分钟」存整数（record_minutes / effective_minutes），
 *     展示与导出统一格式化为「X小时Y分钟」（0 分钟显示「0分钟」，未填显示空）。
 *   · collector_person 保存采集人员名单（姓名、手机号码、身高 cm 整数、头像七牛 key、创建时间）；
 *     手套记录填姓名时可从此名单自动带出手机号。同账号下姓名唯一、手机号码唯一。
 *   · 两张表都按 user_id 隔离（员工录入时记所属主体账号），与 scene_item 一致。
 *
 * 免登录填报（2026-12-31b）：
 *   · 登录后在「采集人员 / 手套采集时长」页生成 10 分钟有效的链接（dc_fill_token），
 *     手机打开 m-fill.html 免登录提交（kind=collector / glove 隔离用途）。
 *   · 采集人员提交：姓名 + 手机号码（均必填且同账号唯一）+ 头像（现场拍照，必填）+ 身高（可选）。
 *   · 手套提交：姓名必须已存在于「采集人员」名单，自动带出该人员手机号；不含有效时长。
 */
const crypto = require('crypto');
const db = require('../db');
const qiniu = require('./qiniu');

const FILL_TTL_SEC = 600;           // 免登录填报链接有效期：10 分钟
const SIGN_SEC = 1800;              // 头像展示签名有效期 30 分钟
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 30;

const _hits = new Map();
function rateOk(key) {
  const now = Date.now();
  const arr = (_hits.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_MAX) { _hits.set(key, arr); return false; }
  arr.push(now);
  _hits.set(key, arr);
  if (_hits.size > 3000) {
    for (const [k, v] of _hits) if (!v.some((t) => now - t < RATE_WINDOW_MS)) _hits.delete(k);
  }
  return true;
}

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

/** 身高（cm 整数）→ 非负整数或 null；数字类型，非法给出提示 */
function parseHeight(v) {
  if (v === null || v === undefined || String(v).trim() === '') return { ok: true, value: null };
  const s = String(v).trim();
  if (!/^\d{1,3}$/.test(s)) return { ok: false, error: '身高请填写整数厘米（如 175）' };
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1 || n > 300) return { ok: false, error: '身高范围请填 1–300 之间的整数厘米' };
  return { ok: true, value: n };
}

function avatarUrlOf(key) {
  return key ? (qiniu.signUrl(key, SIGN_SEC) || '') : '';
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
    height: r.height == null ? null : Number(r.height),
    avatar: avatarUrlOf(r.avatar_key), hasAvatar: !!(r.avatar_key || ''),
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
  if (Object.prototype.hasOwnProperty.call(b, 'height')) {
    const p = parseHeight(b.height);
    if (!p.ok) return p;
    sets.height = p.value;
  }
  return { ok: true, sets };
}

/** 同账号下采集人员姓名唯一、手机号码唯一（编辑时排除自身） */
async function collectorDupCheck({ userId, name, phone, excludeId } = {}) {
  const u = uid(userId);
  const ex = uid(excludeId);
  if (name) {
    const rows = await db.query(
      'SELECT id FROM collector_person WHERE user_id = ? AND name = ? AND id <> ? LIMIT 1', [u, str(name, 128), ex]);
    if (rows.length) return { ok: false, error: '该姓名已存在' };
  }
  if (phone) {
    const rows = await db.query(
      'SELECT id FROM collector_person WHERE user_id = ? AND phone = ? AND id <> ? LIMIT 1', [u, str(phone, 64), ex]);
    if (rows.length) return { ok: false, error: '该手机号码已存在' };
  }
  return { ok: true };
}

/** dataURL → 七牛（头像），返回 { ok, key } 或错误 */
async function uploadAvatar({ userId, dataUrl } = {}) {
  const img = qiniu.decodeImagePayload(dataUrl, '没有收到头像图片');
  if (!img.ok) return img;
  const up = await qiniu.uploadImage(img.buffer, { mime: img.mime, userId: uid(userId), prefix: 'collector' });
  if (!up.ok) return up;
  return { ok: true, key: up.key };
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
  const dataUrl = (body && (body.avatar || body.image)) || '';
  if (!dataUrl) return { ok: false, error: '请上传头像' };
  const dup = await collectorDupCheck({ userId, name: sets.name, phone: sets.phone });
  if (!dup.ok) return dup;
  const up = await uploadAvatar({ userId, dataUrl });
  if (!up.ok) return up;
  sets.avatar_key = up.key;
  const cols = ['user_id', ...Object.keys(sets), 'created_by'];
  const vals = [uid(userId), ...Object.keys(sets).map((k) => sets[k]), str(operator, 64) || null];
  const r = await db.exec(
    `INSERT INTO collector_person (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
  return { ok: true, id: Number(r.insertId) };
}

async function updateCollector({ userId, id, body, operator } = {}) {
  const parsed = collectorSets(body);
  if (!parsed.ok) return parsed;
  const sets = parsed.sets;
  const cid = uid(id);
  const u = uid(userId);
  const newAvatar = (body && body.avatar) || '';
  if (newAvatar) {
    const up = await uploadAvatar({ userId: u, dataUrl: newAvatar });
    if (!up.ok) return up;
    sets.avatar_key = up.key;
  } else {
    // 头像必传：不能清空，已有记录必须已有头像
    const cur = await db.query('SELECT avatar_key FROM collector_person WHERE id = ? AND user_id = ?', [cid, u]);
    if (!cur.length) return { ok: false, error: '采集人员不存在或已删除' };
    if (!cur[0].avatar_key) return { ok: false, error: '请上传头像' };
  }
  const keys = Object.keys(sets);
  if (!keys.length && !operator) return { ok: false, error: '没有要更新的内容' };
  if (Object.prototype.hasOwnProperty.call(parsed.sets, 'name') && !parsed.sets.name) {
    return { ok: false, error: '请填写姓名' };
  }
  const dup = await collectorDupCheck({
    userId, excludeId: id,
    name: Object.prototype.hasOwnProperty.call(parsed.sets, 'name') ? parsed.sets.name : '',
    phone: Object.prototype.hasOwnProperty.call(parsed.sets, 'phone') ? parsed.sets.phone : '',
  });
  if (!dup.ok) return dup;
  const assigns = keys.map((k) => `\`${k}\` = ?`);
  const vals = keys.map((k) => parsed.sets[k]);
  const r = await db.exec(
    `UPDATE collector_person SET ${assigns.join(',')} WHERE id = ? AND user_id = ?`, [...vals, cid, u]);
  return { ok: Number(r.affectedRows) > 0 };
}

/** 登录端给采集人员更换头像（头像必传，传空即拒绝移除） */
async function setCollectorAvatar({ userId, id, dataUrl } = {}) {
  const cid = uid(id);
  const u = uid(userId);
  if (!dataUrl) return { ok: false, error: '头像必传，不能移除' };
  const rows = await db.query('SELECT id FROM collector_person WHERE id = ? AND user_id = ?', [cid, u]);
  if (!rows.length) return { ok: false, error: '采集人员不存在或已删除' };
  const up = await uploadAvatar({ userId: u, dataUrl });
  if (!up.ok) return up;
  await db.exec('UPDATE collector_person SET avatar_key = ? WHERE id = ? AND user_id = ?', [up.key, cid, u]);
  return { ok: true, id: cid, key: up.key, avatar: avatarUrlOf(up.key) };
}

async function deleteCollector({ userId, id } = {}) {
  const r = await db.exec('DELETE FROM collector_person WHERE id = ? AND user_id = ?', [uid(id), uid(userId)]);
  return { ok: Number(r.affectedRows) > 0 };
}

async function exportCollectors({ userId } = {}) {
  const rows = await db.query('SELECT name, phone, height, created_at FROM collector_person WHERE user_id = ? ORDER BY id ASC', [uid(userId)]);
  return {
    header: ['姓名', '手机号码', '身高(cm)', '创建时间'],
    rows: rows.map((r) => [r.name, r.phone, r.height == null ? '' : r.height, r.created_at]),
  };
}

// ── 免登录填报：10 分钟 token（dc_fill_token）──────────────────────────────

const FILL_KINDS = ['collector', 'glove'];

async function createFillToken({ userId, kind, operator } = {}) {
  const k = str(kind, 16);
  if (!FILL_KINDS.includes(k)) return { ok: false, error: '不支持的表单类型' };
  const token = crypto.randomBytes(16).toString('hex');
  await db.exec(
    'INSERT INTO dc_fill_token (token, user_id, kind, created_by, expires_at) VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))',
    [token, uid(userId), k, str(operator, 64) || null, FILL_TTL_SEC]);
  try {
    await db.exec('DELETE FROM dc_fill_token WHERE expires_at < DATE_SUB(NOW(), INTERVAL 1 DAY)');
  } catch (e) { /* 清理失败不影响生成 */ }
  return { ok: true, token, kind: k, ttl: FILL_TTL_SEC };
}

/** 校验 token 是否可用；kind 传了就必须与 token 的用途一致 */
async function fillSession(token, kind) {
  const tk = str(token, 32);
  if (!/^[0-9a-f]{32}$/.test(tk)) return { ok: false, error: '链接无效，请在电脑上重新生成', invalid: true };
  const rows = await db.query(
    `SELECT token, user_id, kind, used_count, TIMESTAMPDIFF(SECOND, NOW(), expires_at) AS left_sec
       FROM dc_fill_token WHERE token = ?`, [tk]);
  if (!rows.length) return { ok: false, error: '链接无效，请在电脑上重新生成', invalid: true };
  const row = rows[0];
  const left = Number(row.left_sec) || 0;
  if (left <= 0) return { ok: false, error: '链接已过期（有效期 10 分钟），请在电脑上重新生成', expired: true };
  if (kind && String(row.kind || '') !== String(kind)) {
    return { ok: false, error: '这个链接不适用于当前表单，请打开对应的填报链接', kindMismatch: true };
  }
  return {
    ok: true, token: tk, kind: String(row.kind || ''),
    userId: Number(row.user_id) || 0, leftSec: left, usedCount: Number(row.used_count) || 0,
  };
}

/** 免登录提交采集人员（姓名、手机号、头像必填；姓名/手机号同账号唯一；身高可选） */
async function submitCollectorFill({ token, body, ip } = {}) {
  const sess = await fillSession(token, 'collector');
  if (!sess.ok) return sess;
  if (!sess.userId) return { ok: false, error: '链接异常，请在电脑上重新生成' };
  if (!rateOk('fill|' + sess.token + '|' + (ip || '?'))) return { ok: false, error: '提交太频繁了，请等一分钟再试' };
  const b = body || {};
  const name = str(b.name, 128);
  const phone = str(b.phone, 64);
  if (!name) return { ok: false, error: '请填写姓名' };
  if (!phone) return { ok: false, error: '请填写手机号码' };
  if (!/^\d[\d\s-]{5,19}$/.test(phone)) return { ok: false, error: '手机号码格式不正确' };
  if (!b.avatar) return { ok: false, error: '请上传头像' };
  const h = parseHeight(b.height);
  if (!h.ok) return h;
  const dup = await collectorDupCheck({ userId: sess.userId, name, phone });
  if (!dup.ok) return dup;
  const up = await uploadAvatar({ userId: sess.userId, dataUrl: b.avatar });
  if (!up.ok) return up;
  const avatarKey = up.key;
  const r = await db.exec(
    'INSERT INTO collector_person (user_id, name, phone, height, avatar_key, created_by) VALUES (?, ?, ?, ?, ?, ?)',
    [sess.userId, name, phone, h.value, avatarKey, 'mobile-fill']);
  await db.exec('UPDATE dc_fill_token SET used_count = used_count + 1 WHERE token = ?', [sess.token]);
  return { ok: true, id: Number(r.insertId), name, phone };
}

/** 免登录提交手套采集时长：姓名必须在采集人员名单内（自动带手机号），不含有效时长 */
async function submitGloveFill({ token, body, ip } = {}) {
  const sess = await fillSession(token, 'glove');
  if (!sess.ok) return sess;
  if (!sess.userId) return { ok: false, error: '链接异常，请在电脑上重新生成' };
  if (!rateOk('fill|' + sess.token + '|' + (ip || '?'))) return { ok: false, error: '提交太频繁了，请等一分钟再试' };
  const b = body || {};
  const name = str(b.name, 128);
  if (!name) return { ok: false, error: '请填写姓名' };
  const people = await db.query(
    'SELECT id, name, phone FROM collector_person WHERE user_id = ? AND name = ? LIMIT 1', [sess.userId, name]);
  if (!people.length) return { ok: false, error: '姓名不存在，请先在电脑端「采集人员」名单中录入该人员' };
  const phone = people[0].phone || '';
  const parsed = gloveSets({
    name, phone, host: b.host, camera: b.camera, old_glove: b.old_glove, new_glove: b.new_glove,
    record_minutes: b.record_minutes, remark: b.remark,
  });
  if (!parsed.ok) return parsed;
  const sets = parsed.sets;
  const cols = ['user_id', ...Object.keys(sets), 'created_by'];
  const vals = [sess.userId, ...Object.keys(sets).map((k) => sets[k]), 'mobile-fill'];
  const r = await db.exec(
    `INSERT INTO glove_duration (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
  await db.exec('UPDATE dc_fill_token SET used_count = used_count + 1 WHERE token = ?', [sess.token]);
  return { ok: true, id: Number(r.insertId), name };
}

module.exports = {
  FILL_TTL_SEC,
  parseMinutes, formatMinutes, parseHeight,
  listGloves, createGlove, updateGlove, deleteGlove, exportGloves,
  listCollectors, createCollector, updateCollector, deleteCollector, exportCollectors, setCollectorAvatar,
  createFillToken, fillSession, submitCollectorFill, submitGloveFill,
};
