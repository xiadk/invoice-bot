-- ============================================================================
-- 升级脚本：拼多多订单 · 人工标记「已开发票」不被平台同步覆盖（2027-01-02）
-- 用途：老库升级：pdd_order 新增 issued_manual / issued_manual_at 两列。
--   · issued_manual=1 表示该单由人工在页面上点了「已开发票」（线下开票），
--     后续「同步订单与发票」不会把 invoice_status 改回平台值（保持 2 已开票）。
-- 执行方式：与「重启服务自动 migrate」等效；二选一即可，重复执行也无妨（幂等）。
--   mysql -u<user> -p<pass> invoice_bot < sql/upgrade/2027-01-02-拼多多人工标记已开发票.sql
-- 说明：所有 DDL 都带 information_schema 判断，可重复执行；不动存量数据（默认 0/NULL）。
-- 回滚（按需，会丢人工标记，务必先备份）：
--   ALTER TABLE `pdd_order` DROP COLUMN `issued_manual_at`;
--   ALTER TABLE `pdd_order` DROP COLUMN `issued_manual`;
-- ============================================================================

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pdd_order' AND COLUMN_NAME = 'issued_manual');
SET @sql := IF(@col = 0,
  'ALTER TABLE `pdd_order` ADD COLUMN `issued_manual` TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''人工标记已开发票（1=是，同步不覆盖 invoice_status）'' AFTER `invoice_status`',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pdd_order' AND COLUMN_NAME = 'issued_manual_at');
SET @sql := IF(@col = 0,
  'ALTER TABLE `pdd_order` ADD COLUMN `issued_manual_at` DATETIME DEFAULT NULL COMMENT ''人工标记已开发票时间'' AFTER `issued_manual`',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;
