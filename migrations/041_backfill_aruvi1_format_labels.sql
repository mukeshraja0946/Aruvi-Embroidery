-- ============================================================================
-- Migration: 041_backfill_aruvi1_format_labels.sql
-- Description: Backfills specific format labels for ARUVI 1 / AED-BLO-01:
--              first file = 'DST', second file = 'JEF USHA 450E'.
-- Database Compatibility: MariaDB 10.x, MySQL 5.7 / 8.0+
-- Idempotent: Yes (Safe to re-run with zero data loss)
-- ============================================================================

-- Find target design ID for ARUVI 1 / AED-BLO-01
SET @target_design_id = NULL;
SELECT id INTO @target_design_id FROM `designs`
WHERE (`sku` = 'AED-BLO-01' OR `title` LIKE '%ARUVI 1%' OR `slug` = 'aed-1')
LIMIT 1;

-- Identify first downloadable file ID
SET @first_file_id = NULL;
SELECT MIN(id) INTO @first_file_id FROM `design_files`
WHERE `design_id` = @target_design_id AND `is_preview` = 0 AND `file_kind` != 'image';

-- Identify second downloadable file ID
SET @second_file_id = NULL;
SELECT MIN(id) INTO @second_file_id FROM `design_files`
WHERE `design_id` = @target_design_id AND `is_preview` = 0 AND `file_kind` != 'image' AND `id` != @first_file_id;

-- Update first file to DST
UPDATE `design_files`
SET `format_label` = 'DST', `label` = 'DST', `format_group` = 'DST'
WHERE `id` = @first_file_id AND @first_file_id IS NOT NULL;

-- Update second file to JEF USHA 450E
UPDATE `design_files`
SET `format_label` = 'JEF USHA 450E', `label` = 'JEF USHA 450E', `format_group` = 'JEF'
WHERE `id` = @second_file_id AND @second_file_id IS NOT NULL;

-- Sync formats string on target design
UPDATE `designs`
SET `formats` = 'DST, JEF USHA 450E'
WHERE `id` = @target_design_id AND @target_design_id IS NOT NULL;
