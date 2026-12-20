/**
 * lib/scene.js — 数据采集 · 场景列表（2026-12-21）
 *
 * 业务口径：
 *   · 一条场景 = scene_item 一行（场景序号/类别/名称/地址/采集员/电话/负责人/备注）
 *     + scene_image 任意张照片（存七牛 key，展示时现签临时链接）。
 *   · 负责人 owner_name 是独立列，公司可在列表逐行修改；导出 Excel 刻意不含该列。
 *   · 数据按 user_id 隔离（员工录入时记所属主体账号），与货单/售后一致。
 *
 * 照片上传（复用货单那套 token 机制，但图片落到 scene_image）：
 *   电脑端生成 5 分钟临时链接 → 手机扫码打开 m-upload.html 拍照直传，
 *   或电脑端 Ctrl+V / 选文件走同一个 token 上传；保存场景时把 token 下的图绑定到 scene_id。
 *   token 只能传图，读不到任何已有数据；过期即废。
 *   ⚠ 删除场景只删库里的行，七牛对象保留（避免误删）。
 */
const crypto = require('crypto');
const db = require('../db');
const qiniu = require('./qiniu');

const TOKEN_TTL_SEC = 300;          // 手机上传链接有效期：5 分钟
const MAX_IMAGES = 99;              // 单场景照片上限（实际足够当作「任意多张」）
const SIGN_SEC = 1800;              // 展示签名有效期 30 分钟
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 60;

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

// 允许的字段（白名单，防止拼进 SQL 的意外列）
const FIELDS = [
  ['scene_no', 64], ['scene_type', 128], ['scene_name', 255],
  ['scene_addr', 512], ['collector', 128], ['phone', 64],
  ['owner_name', 128], ['remark', 512],
];

function fieldSets(body) {
  const sets = {};
  for (const [k, n] of FIELDS) if (Object.prototype.hasOwnProperty.call(body || {}, k)) sets[k] = str(body[k], n);
  return sets;
}

// ── 场景 CRUD ────────────────────────────────────────────────────────────

async function listScenes({ userId, keyword = '', page = 1, size = 50 } = {}) {
  const u = uid(userId);
  const kw = str(keyword, 100);
  const where = ['user_id = ?'];
  const args = [u];
  if (kw) {
    where.push('(scene_no LIKE ? OR scene_name LIKE ? OR scene_type LIKE ? OR collector LIKE ? OR owner_name LIKE ?)');
    const like = '%' + kw + '%';
    args.push(like, like, like, like, like);
  }
  const w = where.join(' AND ');                       // 无别名（给 COUNT 用）
  const wAliased = w.replace(/\buser_id = \?/, 's.user_id = ?');  // 带别名（给列表 SELECT 用）
  const lim = Math.min(500, Math.max(1, Number(size) || 50));
  const off = Math.max(0, ((Number(page) || 1) - 1) * lim);
  const [rows, cnt] = await Promise.all([
    db.query(`SELECT s.*, (SELECT COUNT(*) FROM scene_image i WHERE i.scene_id = s.id) AS image_count `
      + `FROM scene_item s WHERE ${wAliased} ORDER BY s.id DESC LIMIT ? OFFSET ?`, [...args, lim, off]),
    db.query(`SELECT COUNT(*) AS n FROM scene_item WHERE ${w}`, args),
  ]);
  // 每条场景的最新签名图（列表首图缩略图）：一条 SQL 批量取，避免 N+1
  const ids = rows.map((r) => Number(r.id));
  const imgMap = {};
  if (ids.length) {
    const imgs = await db.query(
      `SELECT scene_id, object_key FROM scene_image WHERE scene_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort ASC, id ASC`, ids);
    for (const im of imgs) {
      const sid = Number(im.scene_id);
      if (!imgMap[sid]) {
        const url = qiniu.signUrl(im.object_key, SIGN_SEC);
        if (url) imgMap[sid] = url;
      }
    }
  }
  return {
    ok: true,
    rows: rows.map((r) => Object.assign({}, r, {
      id: Number(r.id),
      imageCount: Number(r.image_count) || 0,
      thumb: imgMap[Number(r.id)] || '',
    })),
    total: Number(cnt[0] && cnt[0].n) || 0,
  };
}

async function getScene({ userId, id } = {}) {
  const rows = await db.query('SELECT * FROM scene_item WHERE id = ? AND user_id = ?', [uid(id), uid(userId)]);
  if (!rows.length) return { ok: false, error: '场景不存在或已删除' };
  const imgs = await db.query(
    'SELECT id, object_key, mime, size FROM scene_image WHERE scene_id = ? AND user_id = ? ORDER BY sort ASC, id ASC',
    [uid(id), uid(userId)]);
  const images = imgs.map((im) => ({
    id: Number(im.id), url: qiniu.signUrl(im.object_key, SIGN_SEC),
    mime: im.mime || '', size: Number(im.size) || 0,
  })).filter((im) => !!im.url);
  return { ok: true, item: rows[0], images };
}

async function createScene({ userId, body, operator, token } = {}) {
  const sets = fieldSets(body);
  if (!sets.scene_name) return { ok: false, error: '请填写场景名称' };
  const cols = ['user_id', ...Object.keys(sets), 'created_by'];
  const vals = [uid(userId), ...Object.keys(sets).map((k) => sets[k]), str(operator, 64) || null];
  const r = await db.exec(
    `INSERT INTO scene_item (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
  const id = Number(r.insertId);
  if (token) await bindTokenToScene({ userId, token, sceneId: id });
  return { ok: true, id };
}

async function updateScene({ userId, id, body, operator } = {}) {
  const sets = fieldSets(body);
  const keys = Object.keys(sets);
  if (!keys.length && !operator) return { ok: false, error: '没有要更新的内容' };
  const assigns = keys.map((k) => `\`${k}\` = ?`);
  const vals = keys.map((k) => sets[k]);
  assigns.push('updated_at = NOW()');
  const r = await db.exec(
    `UPDATE scene_item SET ${assigns.join(',')} WHERE id = ? AND user_id = ?`, [...vals, uid(id), uid(userId)]);
  return { ok: Number(r.affectedRows) > 0 };
}

/** 公司逐行改负责人（只动 owner_name，不碰其它字段） */
async function setOwnerName({ userId, id, ownerName } = {}) {
  const name = str(ownerName, 128);
  const r = await db.exec(
    'UPDATE scene_item SET owner_name = ?, updated_at = NOW() WHERE id = ? AND user_id = ?',
    [name, uid(id), uid(userId)]);
  return { ok: Number(r.affectedRows) > 0, ownerName: name };
}

/** 删除场景：库里的行 + 图片行一起删，七牛对象保留（避免误删） */
async function deleteScene({ userId, id } = {}) {
  const sid = uid(id);
  const rows = await db.query('SELECT id FROM scene_item WHERE id = ? AND user_id = ?', [sid, uid(userId)]);
  if (!rows.length) return { ok: false, error: '场景不存在或已删除' };
  await db.exec('DELETE FROM scene_image WHERE scene_id = ? AND user_id = ?', [sid, uid(userId)]);
  await db.exec('DELETE FROM scene_item WHERE id = ? AND user_id = ?', [sid, uid(userId)]);
  return { ok: true, id: sid };
}

/**
 * 导出数据：**不含负责人列**。图片列给签名 URL（HTML .xls 里用 <img> 直接展示、可另存）。
 * 返回 { header: [...], rows: [[...], ...] }，由 server.js 组装成 Excel/HTML。
 */
async function exportData({ userId } = {}) {
  const rows = await db.query(
    'SELECT scene_no, scene_type, scene_name, scene_addr, collector, phone, remark, id FROM scene_item '
    + 'WHERE user_id = ? ORDER BY id ASC', [uid(userId)]);
  const ids = rows.map((r) => Number(r.id));
  const imgs = ids.length
    ? await db.query(`SELECT scene_id, object_key FROM scene_image WHERE scene_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort ASC, id ASC`, ids)
    : [];
  const byScene = {};
  for (const im of imgs) {
    const sid = Number(im.scene_id);
    const url = qiniu.signUrl(im.object_key, SIGN_SEC);
    if (!url) continue;
    (byScene[sid] = byScene[sid] || []).push(url);
  }
  const header = ['场景序号', '场景类别', '场景名称', '场景地址', '采集员信息', '电话',
    '门头照', '图片一', '图片二', '图片三', '图片四', '图片五', '图片六', '图片七', '图片八', '图片九',
    '备注', '更多图片'];
  const out = rows.map((r) => {
    const urls = byScene[Number(r.id)] || [];
    const cells = [r.scene_no, r.scene_type, r.scene_name, r.scene_addr, r.collector, r.phone];
    // 第 1 张当门头照，其后依次图片一~图片九（urls[0]..urls[9]）
    for (let i = 0; i < 10; i += 1) cells.push(urls[i] || '');
    cells.push(r.remark || '');
    cells.push(urls.slice(10).join(' '));   // 超过 10 张的塞进「更多图片」
    return cells;
  });
  return { header, rows: out, ownerColumnExcluded: true };
}

// ── 手机/电脑上传：临时 token（复用 waybill_upload_token 存 token，图片落 scene_image）──

async function createUploadToken({ userId, operator, ttlSec } = {}) {
  const token = crypto.randomBytes(16).toString('hex');
  const ttl = Math.min(3600, Math.max(60, Number(ttlSec) || TOKEN_TTL_SEC));
  await db.exec(
    'INSERT INTO waybill_upload_token (token, user_id, created_by, expires_at) VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))',
    [token, uid(userId), str(operator, 64) || null, ttl]);
  // 顺打扫过期 token 与其下未绑定的图（七牛对象不动）
  try {
    await db.exec(`DELETE i FROM scene_image i JOIN waybill_upload_token t ON t.token = i.token
      WHERE i.scene_id = 0 AND t.expires_at < DATE_SUB(NOW(), INTERVAL 1 DAY)`);
    await db.exec('DELETE FROM waybill_upload_token WHERE expires_at < DATE_SUB(NOW(), INTERVAL 1 DAY)');
  } catch (e) { /* 忽略 */ }
  return { ok: true, token, ttl, max: MAX_IMAGES };
}

async function uploadSession(token) {
  const tk = str(token, 32);
  if (!/^[0-9a-f]{32}$/.test(tk)) return { ok: false, error: '链接无效，请让电脑上重新生成' };
  const rows = await db.query(
    `SELECT t.token, t.user_id, TIMESTAMPDIFF(SECOND, NOW(), t.expires_at) AS left_sec,
            (SELECT COUNT(*) FROM scene_image i WHERE i.token = t.token AND i.scene_id = 0) AS img_count
       FROM waybill_upload_token t WHERE t.token = ?`, [tk]);
  if (!rows.length) return { ok: false, error: '链接无效，请让电脑上重新生成', invalid: true };
  const left = Number(rows[0].left_sec) || 0;
  if (left <= 0) return { ok: false, error: '链接已过期，请让电脑上重新生成', expired: true };
  return {
    ok: true, token: tk, userId: Number(rows[0].user_id) || 0,
    leftSec: left, imgCount: Number(rows[0].img_count) || 0, max: MAX_IMAGES,
  };
}

async function uploadImageToToken({ token, dataUrl, ip } = {}) {
  const sess = await uploadSession(token);
  if (!sess.ok) return sess;
  if (!sess.userId) return { ok: false, error: '上传链接异常，请让电脑上重新生成' };
  if (sess.imgCount >= MAX_IMAGES) return { ok: false, error: `最多传 ${MAX_IMAGES} 张，已经够了` };
  if (!rateOk(token + '|' + (ip || '?'))) return { ok: false, error: '上传太频繁了，请等一分钟再试' };
  const img = qiniu.decodeImagePayload(dataUrl, '没有收到图片');
  if (!img.ok) return img;
  const up = await qiniu.uploadImage(img.buffer, { mime: img.mime, userId: sess.userId, prefix: 'scene' });
  if (!up.ok) return up;
  const r = await db.exec(
    'INSERT INTO scene_image (user_id, scene_id, token, object_key, mime, size, sort) VALUES (?, 0, ?, ?, ?, ?, ?)',
    [sess.userId, sess.token, up.key, up.mime, up.size, sess.imgCount]);
  return { ok: true, id: Number(r.insertId), count: sess.imgCount + 1, max: MAX_IMAGES, leftSec: sess.leftSec };
}

async function tokenImages({ userId, token } = {}) {
  const tk = str(token, 32);
  if (!tk) return [];
  const rows = await db.query(
    'SELECT id, object_key, mime, size FROM scene_image WHERE token = ? AND user_id = ? AND scene_id = 0 ORDER BY sort ASC, id ASC',
    [tk, uid(userId)]);
  return rows.map((i) => ({
    id: Number(i.id), url: qiniu.signUrl(i.object_key, SIGN_SEC),
    mime: i.mime || '', size: Number(i.size) || 0,
  })).filter((i) => !!i.url);
}

async function removeTokenImage({ userId, id } = {}) {
  const iid = uid(id);
  if (!iid) return { ok: false, error: '缺少图片 id' };
  const rows = await db.query('SELECT id FROM scene_image WHERE id = ? AND user_id = ? AND scene_id = 0', [iid, uid(userId)]);
  if (!rows.length) return { ok: false, error: '图片不存在（可能已经保存了）' };
  await db.exec('DELETE FROM scene_image WHERE id = ? AND user_id = ?', [iid, uid(userId)]);
  return { ok: true, id: iid };
}

/** 保存场景时把 token 下的图绑定到 scene_id（清空 token） */
async function bindTokenToScene({ userId, token, sceneId } = {}) {
  const tk = str(token, 32);
  if (!tk) return 0;
  const r = await db.exec(
    'UPDATE scene_image SET scene_id = ?, token = NULL WHERE token = ? AND user_id = ? AND scene_id = 0',
    [uid(sceneId), tk, uid(userId)]);
  return Number(r.affectedRows) || 0;
}

module.exports = {
  TOKEN_TTL_SEC, MAX_IMAGES,
  listScenes, getScene, createScene, updateScene, setOwnerName, deleteScene, exportData,
  createUploadToken, uploadSession, uploadImageToToken, tokenImages, removeTokenImage, bindTokenToScene,
};
