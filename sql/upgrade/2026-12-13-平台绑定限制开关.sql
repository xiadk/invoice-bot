-- ============================================================================
-- 升级脚本：app_user 增加「平台绑定限制」开关列（2026-12-13）
-- 用途：超管可在用户列表逐用户开关「平台绑定限制」。
--       1=启用（默认，与现有行为一致：单账号锁定 + 混账号数据拒收）；
--       0=关闭（跳过全部绑定校验，可登录/导入/拉取不同平台账号的数据）。
--       关闭只暂停校验，不删除已绑定字段；重新打开后仍按已绑定账号校验。
--
-- 执行方式（二选一，效果相同）：
--   1) 重启服务：db.js 的 migrate() 会自动幂等加列（推荐，无需手工）
--   2) 手工执行：mysql -uroot -p invoice_bot < sql/upgrade/2026-12-13-平台绑定限制开关.sql
--
-- 存量说明：新列默认 1 —— 所有存量用户升级后仍然是「启用限制」，行为零变化。
--           绝不会因升级而把现有账号的限制悄悄放开。
--
-- 回滚（列可保留不删，无害；彻底回滚才执行）：
--   ALTER TABLE `app_user` DROP COLUMN `platform_bind_enforce`;
-- ============================================================================

SET @db := DATABASE();

SET @sql := (SELECT IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA=@db AND TABLE_NAME='app_user' AND COLUMN_NAME='platform_bind_enforce'),
  'SELECT 1',
  'ALTER TABLE `app_user` ADD COLUMN `platform_bind_enforce` TINYINT(1) NOT NULL DEFAULT 1 COMMENT ''是否启用平台绑定限制（1=启用：单账号锁定+混账号拒收，默认；0=关闭：跳过全部绑定校验）'' AFTER `pdd_bound_name`'
));
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;
