-- ============================================================================
-- 升级脚本：新增「注册申请」表 signup_apply（2026-12-01）
-- 用途：登录页开放自助注册入口；提交后进入申请列表，由客服联系后再由超管建号。
--       注册不等于开账号，不写 app_user。
--
-- 执行方式（二选一，效果相同）：
--   1) 重启服务：db.js 的 migrate() 会自动幂等建表（推荐，无需手工）
--   2) 手工执行：mysql -h127.0.0.1 -P3306 -uroot -p invoice_bot < sql/upgrade/2026-12-01-注册申请表.sql
--
-- 回滚：DROP TABLE `signup_apply`;（仅删除本表，不影响任何业务数据）
-- ============================================================================

CREATE TABLE IF NOT EXISTS `signup_apply` (
  `id`           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT '申请ID',
  `company_name` VARCHAR(200)  NOT NULL                COMMENT '公司名称（开票抬头）',
  `tax_no`       VARCHAR(32)   NOT NULL                COMMENT '纳税人识别号（统一社会信用代码18位/旧税号15位）',
  `phone`        VARCHAR(20)   NOT NULL                COMMENT '联系手机号',
  `status`       ENUM('pending','contacted') NOT NULL DEFAULT 'pending' COMMENT '状态：pending=待客服联系，contacted=已联系',
  `ip`           VARCHAR(64)   NOT NULL DEFAULT ''     COMMENT '来源 IP',
  `created_at`   DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '提交时间',
  PRIMARY KEY (`id`),
  KEY `idx_signup_phone` (`phone`),
  KEY `idx_signup_created` (`created_at`),
  KEY `idx_signup_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='注册申请（客户自助提交，客服联系后由超管建号）';
