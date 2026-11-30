-- ============================================================================
-- Migration: 040_add_file_selection_format_labels.sql
-- Description: Adds format_label and format_group to design_files table,
--              adds selected_file_id to cart_items and order_items for per-file
--              purchase and download selection.
-- Database Compatibility: MariaDB 10.x, MySQL 5.7 / 8.0+
-- Idempotent: Yes (Safe to re-run with zero data loss)
-- ============================================================================

SET @dbname = DATABASE();

-- 1. design_files.format_label
SELECT COUNT(*) INTO @col_exists FROM information_schema.columns 
WHERE table_schema = @dbname AND table_name = 'design_files' AND column_name = 'format_label';
SET @query = IF(@col_exists = 0, 'ALTER TABLE `design_files` ADD COLUMN `format_label` VARCHAR(150) DEFAULT NULL AFTER `label`', 'SELECT 1');
PREPARE stmt FROM @query; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 2. design_files.format_group
SELECT COUNT(*) INTO @col_exists FROM information_schema.columns 
WHERE table_schema = @dbname AND table_name = 'design_files' AND column_name = 'format_group';
SET @query = IF(@col_exists = 0, 'ALTER TABLE `design_files` ADD COLUMN `format_group` VARCHAR(100) DEFAULT NULL AFTER `format_label`', 'SELECT 1');
PREPARE stmt FROM @query; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 3. cart_items.selected_file_id
SELECT COUNT(*) INTO @col_exists FROM information_schema.columns 
WHERE table_schema = @dbname AND table_name = 'cart_items' AND column_name = 'selected_file_id';
SET @query = IF(@col_exists = 0, 'ALTER TABLE `cart_items` ADD COLUMN `selected_file_id` INT DEFAULT NULL AFTER `design_id`, ADD INDEX `idx_ci_selected_file` (`selected_file_id`)', 'SELECT 1');
PREPARE stmt FROM @query; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4. order_items.selected_file_id
SELECT COUNT(*) INTO @col_exists FROM information_schema.columns 
WHERE table_schema = @dbname AND table_name = 'order_items' AND column_name = 'selected_file_id';
SET @query = IF(@col_exists = 0, 'ALTER TABLE `order_items` ADD COLUMN `selected_file_id` INT DEFAULT NULL AFTER `design_id`, ADD INDEX `idx_oi_selected_file` (`selected_file_id`)', 'SELECT 1');
PREPARE stmt FROM @query; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 5. Backfill existing design_files.format_label from label or file_format if null
UPDATE `design_files`
SET `format_label` = TRIM(`label`)
WHERE (`format_label` IS NULL OR `format_label` = '')
  AND `label` IS NOT NULL AND TRIM(`label`) != '';

UPDATE `design_files`
SET `format_label` = UPPER(TRIM(`file_format`))
WHERE (`format_label` IS NULL OR `format_label` = '')
  AND `file_format` IS NOT NULL AND TRIM(`file_format`) != ''
  AND `file_kind` != 'image' AND `is_preview` = 0;
