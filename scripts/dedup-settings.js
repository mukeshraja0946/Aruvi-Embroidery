/**
 * Safe Settings Deduplication & Single-Row Integrity Tool
 * Usage:
 *   node scripts/dedup-settings.js           (dry-run report only - default)
 *   node scripts/dedup-settings.js --apply   (backup JSON + deduplicate inside tx + enforce UNIQUE KEY)
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
dotenv.config();

const db = require('../config/db');

async function main() {
  const applyMode = process.argv.includes('--apply');

  if (!db.isConnected()) {
    await db.initPool();
  }
  if (!db.isConnected()) {
    console.error('[dedup-settings] Database is not connected. Aborting.');
    process.exit(1);
  }

  const dupKeys = await db.query(
    'SELECT setting_key, COUNT(*) AS cnt FROM settings GROUP BY setting_key HAVING COUNT(*) > 1 ORDER BY setting_key ASC'
  );

  const uniqueIndexRows = await db.query(
    `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'settings' AND COLUMN_NAME = 'setting_key' AND NON_UNIQUE = 0`
  );
  const hasUniqueKey = Array.isArray(uniqueIndexRows) && uniqueIndexRows.length > 0;

  console.log(`[dedup-settings] Mode: ${applyMode ? 'APPLY' : 'DRY-RUN'}`);
  console.log(`[dedup-settings] Duplicate keys found: ${(dupKeys || []).length}`);
  console.log(`[dedup-settings] UNIQUE index on settings.setting_key present: ${hasUniqueKey ? 'YES (' + uniqueIndexRows.map(r => r.INDEX_NAME).join(', ') + ')' : 'NO'}`);

  const plan = [];
  for (const dk of (dupKeys || [])) {
    const rows = await db.query(
      'SELECT id, setting_key, setting_value, updated_at FROM settings WHERE setting_key = ? ORDER BY COALESCE(updated_at, "1970-01-01 00:00:00") DESC, id DESC',
      [dk.setting_key]
    );
    const keep = rows[0];
    const drop = rows.slice(1);
    plan.push({ setting_key: dk.setting_key, keep, drop });
    console.log(
      `  - Key "${dk.setting_key}" (${rows.length} rows): KEEP id=${keep.id} (updated_at=${keep.updated_at}), DROP ids=[${drop.map(r => r.id).join(', ')}]`
    );
  }

  if (!applyMode) {
    console.log('[dedup-settings] Dry-run complete. Re-run with --apply to write backup and execute.');
    process.exit(0);
  }

  const allRows = await db.query('SELECT id, setting_key, setting_value, updated_at FROM settings ORDER BY setting_key ASC, id ASC');
  const backupDir = path.join(__dirname, '..', 'backups');
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `settings-backup-${stamp}.json`);
  fs.writeFileSync(backupPath, JSON.stringify({
    createdAt: new Date().toISOString(),
    duplicateCount: plan.length,
    hadUniqueKey: hasUniqueKey,
    plan,
    rows: allRows || []
  }, null, 2));
  console.log(`[dedup-settings] Backup written to: ${backupPath}`);

  const conn = await db.getConnection();
  try {
    await conn.query("SELECT GET_LOCK('aruvi_settings_write_lock', 5)");
    await conn.beginTransaction();

    if (plan.length > 0) {
      const [delRes] = await conn.query(
        `DELETE s1
         FROM settings s1
         INNER JOIN settings s2
           ON s1.setting_key = s2.setting_key
          AND (
               COALESCE(s1.updated_at, '1970-01-01 00:00:00') < COALESCE(s2.updated_at, '1970-01-01 00:00:00')
            OR (
                 COALESCE(s1.updated_at, '1970-01-01 00:00:00') = COALESCE(s2.updated_at, '1970-01-01 00:00:00')
             AND s1.id < s2.id
            )
          )`
      );
      console.log(`[dedup-settings] Deleted ${delRes.affectedRows} duplicate rows.`);
    }

    await conn.query('ALTER TABLE settings MODIFY COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
    if (!hasUniqueKey) {
      await conn.query('ALTER TABLE settings ADD UNIQUE KEY uq_settings_setting_key (setting_key)');
      console.log('[dedup-settings] Added UNIQUE KEY uq_settings_setting_key (setting_key).');
    }

    await conn.commit();
    console.log('[dedup-settings] Applied successfully.');
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error('[dedup-settings] Failed and rolled back:', err.message);
    process.exit(1);
  } finally {
    await conn.query("SELECT RELEASE_LOCK('aruvi_settings_write_lock')").catch(() => {});
    conn.release();
  }

  process.exit(0);
}

main().catch(err => {
  console.error('[dedup-settings] Unexpected error:', err);
  process.exit(1);
});
