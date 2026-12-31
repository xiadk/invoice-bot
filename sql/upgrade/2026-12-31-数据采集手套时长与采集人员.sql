-- ============================================================================
-- 升级脚本：数据采集 · 手套采集时长 + 采集人员（2026-12-31）
-- 用途：老库升级，新增两个菜单开关列 + 两张业务表。
-- 执行方式：与「重启服务自动 migrate」等效；二选一即可，重复执行也无妨（幂等）。
--   mysql -u<user> -p<pass> invoice_bot < sql/upgrade/2026-12-31-数据采集手套时长与采集人员.sql
-- 说明：所有 DDL 都带 information_schema 判断，可重复执行；不动存量数据。
-- 回滚（按需，会丢这两张表的数据，务必先备份）：
--   DROP TABLE IF EXISTS `collector_person`;
--   DROP TABLE IF EXISTS `glove_duration`;
--   ALTER TABLE `app_user` DROP COLUMN `collector_enabled`;
--   ALTER TABLE `app_user` DROP COLUMN `glove_enabled`;
-- ============================================================================

-- 1) 菜单开关列
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_user' AND COLUMN_NAME = 'glove_enabled');
SET @sql := IF(@col = 0,
  'ALTER TABLE `app_user` ADD COLUMN `glove_enabled` TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否允许查看数据采集-手套采集时长（1=开启，超级管理员始终可见）''',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_user' AND COLUMN_NAME = 'collector_enabled');
SET @sql := IF(@col = 0,
  'ALTER TABLE `app_user` ADD COLUMN `collector_enabled` TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否允许查看数据采集-采集人员（1=开启，超级管理员始终可见）''',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- 2) 手套采集时长主表（时长按分钟入库，展示为「X小时Y分钟」）
SET @t := (SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'glove_duration');
SET @sql := IF(@t = 0,
  'CREATE TABLE `glove_duration` (
     `id`                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
     `user_id`           INT           NOT NULL DEFAULT 1   COMMENT ''数据归属用户（员工录入时记所属主体账号）'',
     `name`              VARCHAR(128)  NOT NULL DEFAULT ''''  COMMENT ''姓名'',
     `phone`             VARCHAR(64)   NOT NULL DEFAULT ''''  COMMENT ''手机号码'',
     `host`              VARCHAR(64)   NOT NULL DEFAULT ''''  COMMENT ''主机'',
     `camera`            VARCHAR(64)   NOT NULL DEFAULT ''''  COMMENT ''相机'',
     `old_glove`         VARCHAR(64)   NOT NULL DEFAULT ''''  COMMENT ''旧手套'',
     `new_glove`         VARCHAR(64)   NOT NULL DEFAULT ''''  COMMENT ''新手套'',
     `record_minutes`    INT UNSIGNED  DEFAULT NULL         COMMENT ''录制总时长（分钟，展示为 X小时Y分钟）'',
     `effective_minutes` INT UNSIGNED  DEFAULT NULL         COMMENT ''有效时长（分钟，展示为 X小时Y分钟）'',
     `remark`            VARCHAR(512)  NOT NULL DEFAULT ''''  COMMENT ''备注'',
     `created_by`        VARCHAR(64)   DEFAULT NULL         COMMENT ''创建人登录账号'',
     `created_at`        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
     `updated_at`        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
     PRIMARY KEY (`id`), KEY `idx_glove_user` (`user_id`, `id`)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT=''数据采集-手套采集时长''',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- 3) 采集人员名单
SET @t := (SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'collector_person');
SET @sql := IF(@t = 0,
  'CREATE TABLE `collector_person` (
     `id`         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
     `user_id`    INT           NOT NULL DEFAULT 1   COMMENT ''数据归属用户（与 glove_duration 一致）'',
     `name`       VARCHAR(128)  NOT NULL DEFAULT ''''  COMMENT ''姓名'',
     `phone`      VARCHAR(64)   NOT NULL DEFAULT ''''  COMMENT ''手机号码'',
     `created_by` VARCHAR(64)   DEFAULT NULL         COMMENT ''创建人登录账号'',
     `created_at` DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
     PRIMARY KEY (`id`), KEY `idx_cp_user` (`user_id`, `id`)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT=''数据采集-采集人员名单''',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;
