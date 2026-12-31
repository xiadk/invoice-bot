-- ============================================================================
-- 升级脚本：数据采集 · 采集人员身高/头像 + 免登录填报令牌（2026-12-31b）
-- 用途：老库升级：
--   1) collector_person 新增 height（身高，cm 整数）与 avatar_key（头像七牛 key）两列
--   2) 新增 dc_fill_token 表（10 分钟免登录填报令牌，kind 区分 collector / glove）
-- 执行方式：与「重启服务自动 migrate」等效；二选一即可，重复执行也无妨（幂等）。
--   mysql -u<user> -p<pass> invoice_bot < sql/upgrade/2026-12-31b-数据采集身高头像与免登录填报.sql
-- 说明：所有 DDL 都带 information_schema 判断，可重复执行；不动存量数据。
-- 回滚（按需，会丢填报令牌数据，务必先备份）：
--   DROP TABLE IF EXISTS `dc_fill_token`;
--   ALTER TABLE `collector_person` DROP COLUMN `avatar_key`;
--   ALTER TABLE `collector_person` DROP COLUMN `height`;
-- ============================================================================

-- 1) collector_person.height
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'collector_person' AND COLUMN_NAME = 'height');
SET @sql := IF(@col = 0,
  'ALTER TABLE `collector_person` ADD COLUMN `height` INT DEFAULT NULL COMMENT ''身高（cm，整数）'' AFTER `phone`',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- 2) collector_person.avatar_key
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'collector_person' AND COLUMN_NAME = 'avatar_key');
SET @sql := IF(@col = 0,
  'ALTER TABLE `collector_person` ADD COLUMN `avatar_key` VARCHAR(512) NOT NULL DEFAULT '''' COMMENT ''头像七牛 object_key（展示时签名）'' AFTER `height`',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- 3) dc_fill_token
SET @t := (SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'dc_fill_token');
SET @sql := IF(@t = 0,
  'CREATE TABLE `dc_fill_token` (
     `token`      CHAR(32)      NOT NULL,
     `user_id`    INT           NOT NULL DEFAULT 1   COMMENT ''数据归属用户（= 生成链接的人所属主体）'',
     `kind`       VARCHAR(16)   NOT NULL DEFAULT ''''  COMMENT ''collector=采集人员填报；glove=手套采集时长填报'',
     `created_by` VARCHAR(64)   DEFAULT NULL         COMMENT ''生成链接的人（登录账号）'',
     `expires_at` DATETIME      NOT NULL             COMMENT ''失效时间（生成后 10 分钟）'',
     `used_count` INT           NOT NULL DEFAULT 0   COMMENT ''已成功提交次数（仅统计）'',
     `created_at` DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
     PRIMARY KEY (`token`),
     KEY `idx_dft_expire` (`expires_at`),
     KEY `idx_dft_user` (`user_id`, `created_at`)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT=''数据采集免登录填报临时令牌（10 分钟有效）''',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;
