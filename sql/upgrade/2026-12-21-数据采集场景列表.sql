-- ============================================================================
-- 升级脚本：数据采集 · 场景列表（2026-12-21）
-- 用途：老库升级，新增菜单开关列 + 场景主表 + 场景照片表。
-- 执行方式：与「重启服务自动 migrate」等效；二选一即可，不要重复执行也无妨（幂等）。
--   mysql -u<user> -p<pass> invoice_bot < sql/upgrade/2026-12-21-数据采集场景列表.sql
-- 说明：所有 DDL 都带 information_schema 判断，可重复执行。
-- 回滚（按需，会丢场景数据，务必先备份）：
--   DROP TABLE IF EXISTS `scene_image`;
--   DROP TABLE IF EXISTS `scene_item`;
--   ALTER TABLE `app_user` DROP COLUMN `scene_enabled`;
-- ============================================================================

-- 1) 菜单开关列
SET @col := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_user' AND COLUMN_NAME = 'scene_enabled');
SET @sql := IF(@col = 0,
  'ALTER TABLE `app_user` ADD COLUMN `scene_enabled` TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''是否允许查看数据采集-场景列表（1=开启，超级管理员始终可见）''',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- 2) 场景主表
SET @t := (SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'scene_item');
SET @sql := IF(@t = 0,
  'CREATE TABLE `scene_item` (
     `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
     `user_id` INT NOT NULL DEFAULT 1 COMMENT ''数据归属用户（员工录入时记所属主体账号）'',
     `scene_no` VARCHAR(64) NOT NULL DEFAULT '''' COMMENT ''场景序号'',
     `scene_type` VARCHAR(128) NOT NULL DEFAULT '''' COMMENT ''场景类别'',
     `scene_name` VARCHAR(255) NOT NULL DEFAULT '''' COMMENT ''场景名称'',
     `scene_addr` VARCHAR(512) NOT NULL DEFAULT '''' COMMENT ''场景地址'',
     `collector` VARCHAR(128) NOT NULL DEFAULT '''' COMMENT ''采集员信息'',
     `phone` VARCHAR(64) NOT NULL DEFAULT '''' COMMENT ''电话'',
     `owner_name` VARCHAR(128) NOT NULL DEFAULT '''' COMMENT ''负责人（公司可在列表逐行修改；导出不含此列）'',
     `remark` VARCHAR(512) NOT NULL DEFAULT '''' COMMENT ''备注'',
     `created_by` VARCHAR(64) DEFAULT NULL COMMENT ''创建人登录账号'',
     `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
     PRIMARY KEY (`id`), KEY `idx_scene_user` (`user_id`, `id`)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT=''数据采集-场景列表''',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;

-- 3) 场景照片表
SET @t := (SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'scene_image');
SET @sql := IF(@t = 0,
  'CREATE TABLE `scene_image` (
     `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
     `user_id` INT NOT NULL DEFAULT 1 COMMENT ''数据归属用户'',
     `scene_id` BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT ''所属场景（0=待绑定）'',
     `token` CHAR(32) DEFAULT NULL COMMENT ''上传临时令牌'',
     `object_key` VARCHAR(512) NOT NULL COMMENT ''七牛对象 key'',
     `mime` VARCHAR(64) DEFAULT NULL,
     `size` INT UNSIGNED DEFAULT NULL,
     `sort` INT NOT NULL DEFAULT 0,
     `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
     PRIMARY KEY (`id`),
     KEY `idx_si_scene` (`scene_id`, `user_id`, `sort`),
     KEY `idx_si_token` (`token`, `user_id`)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT=''数据采集-场景照片''',
  'SELECT 1');
PREPARE st FROM @sql; EXECUTE st; DEALLOCATE PREPARE st;
