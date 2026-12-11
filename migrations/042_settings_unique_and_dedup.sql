-- ============================================================================
-- Migration: 042_settings_unique_and_dedup.sql
-- Description: Deduplicates any duplicate setting_key rows (keeping newest
--              by updated_at DESC, id DESC) and guarantees a single UNIQUE
--              constraint on settings.setting_key plus auto-updating updated_at.
-- Idempotent: Yes (Safe to re-run with zero data loss)
-- ============================================================================

-- 1. Remove any duplicate setting_key rows, keeping the newest row per key
DELETE s1
FROM `settings` s1
INNER JOIN `settings` s2
  ON s1.`setting_key` = s2.`setting_key`
 AND (
      COALESCE(s1.`updated_at`, '1970-01-01 00:00:00') < COALESCE(s2.`updated_at`, '1970-01-01 00:00:00')
   OR (
        COALESCE(s1.`updated_at`, '1970-01-01 00:00:00') = COALESCE(s2.`updated_at`, '1970-01-01 00:00:00')
    AND s1.`id` < s2.`id`
   )
 );

-- 2. Ensure updated_at always auto-updates on UPDATE
ALTER TABLE `settings`
  MODIFY COLUMN `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP;

-- 3. Ensure UNIQUE index exists on setting_key without adding a duplicate index
SET @dbname = DATABASE();
SELECT COUNT(*) INTO @uq_exists
FROM information_schema.STATISTICS
WHERE table_schema = @dbname
  AND table_name = 'settings'
  AND column_name = 'setting_key'
  AND non_unique = 0;

SET @uq_sql = IF(
  @uq_exists = 0,
  'ALTER TABLE `settings` ADD UNIQUE KEY `uq_settings_setting_key` (`setting_key`)',
  'SELECT 1'
);
PREPARE stmt_uq FROM @uq_sql;
EXECUTE stmt_uq;
DEALLOCATE PREPARE stmt_uq;
