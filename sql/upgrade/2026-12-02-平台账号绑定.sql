-- ============================================================================
-- 升级脚本：app_user 增加「平台账号绑定」4 列（2026-12-02）
-- 用途：一个数据归属账号首次登录 1688 / 拼多多时锁定其平台账号 ID，
--       之后再登录别的账号直接拒绝；拉取/导入的数据若不属于绑定账号也拒绝入库。
--       防止同一账号混拉、混导不同平台账号的数据。
--
-- 执行方式（二选一，效果相同）：
--   1) 重启服务：db.js 的 migrate() 会自动幂等加列（推荐，无需手工）
--   2) 手工执行：mysql -h127.0.0.1 -P3306 -uroot -p invoice_bot < sql/upgrade/2026-12-02-平台账号绑定.sql
--
-- 存量说明：4 列全部默认 NULL —— 老账号保持「未绑定」，历史数据一律不动。
--           规则只对之后的登录/拉取/导入生效；首次登录才写入绑定。
--
-- 回滚（列可保留不删，无害；彻底回滚才执行）：
--   ALTER TABLE `app_user`
--     DROP COLUMN `ali_bound_unb`, DROP COLUMN `ali_bound_login`,
--     DROP COLUMN `pdd_bound_uid`, DROP COLUMN `pdd_bound_name`;
-- ============================================================================

SET @db := DATABASE();

-- ali_bound_unb：1688 平台账号 ID（unb），首次登录锁定
SET @sql := (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA=@db AND TABLE_NAME='app_user' AND COLUMN_NAME='ali_bound_unb'),
  'SELECT 1',
  'ALTER TABLE `app_user` ADD COLUMN `ali_bound_unb` VARCHAR(64) DEFAULT NULL COMMENT ''绑定的1688平台账号ID(unb)，首次登录锁定，换号拒收'''
));
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- ali_bound_login：1688 会员名（buyer_login），首次拉取/导入时学习锁定
SET @sql := (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA=@db AND TABLE_NAME='app_user' AND COLUMN_NAME='ali_bound_login'),
  'SELECT 1',
  'ALTER TABLE `app_user` ADD COLUMN `ali_bound_login` VARCHAR(128) DEFAULT NULL COMMENT ''绑定的1688会员名(buyer_login)，首次拉取/导入时学习'''
));
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- pdd_bound_uid：拼多多账号 ID（pdduid），首次登录锁定
SET @sql := (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA=@db AND TABLE_NAME='app_user' AND COLUMN_NAME='pdd_bound_uid'),
  'SELECT 1',
  'ALTER TABLE `app_user` ADD COLUMN `pdd_bound_uid` VARCHAR(64) DEFAULT NULL COMMENT ''绑定的拼多多账号ID(pdduid)，首次登录锁定，换号拒收'''
));
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- pdd_bound_name：拼多多账号名（展示用）
SET @sql := (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA=@db AND TABLE_NAME='app_user' AND COLUMN_NAME='pdd_bound_name'),
  'SELECT 1',
  'ALTER TABLE `app_user` ADD COLUMN `pdd_bound_name` VARCHAR(128) DEFAULT NULL COMMENT ''绑定的拼多多账号名(展示用)'''
));
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;
