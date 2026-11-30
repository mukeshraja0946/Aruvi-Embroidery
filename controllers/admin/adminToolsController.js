const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

const db = require('../../config/db');
const storage = require('../../config/storage');
const healthCheckService = require('../../services/healthCheckService');
const { runBackup, backupsDir, getBackupsList, restoreFromZip, getBackupDir } = require('../../scripts/backup');
const Design = require('../../models/Design');
const ActivityLog = require('../../models/ActivityLog');
const { checkSystemHealth, checkSchemaSafetyOnStartup } = require('../../services/schemaHealthService');
const { runPendingMigrations } = require('../../services/migrationRunner');
const bulkPriceService = require('../../services/bulkPriceService');
const bulkStitchService = require('../../services/bulkStitchService');

const projectRoot = path.resolve(__dirname, '../..');
const stagingBaseDir = path.join(projectRoot, 'scratch', 'relink_staging');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Normalizes text for matching SKU, title, or filename.
 * E.g., "AED-BLO-01" -> "aedblo01", "AED 2" -> "aed2"
 */
function normalizeKey(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Helper to match an extracted filename to existing database designs
 * Supports SKU suffixes: e.g. AED-BLO-01.zip, AED-BLO-01_2.zip, AED-BLO-01-front.zip, AED-BLO-01 (3).png, AED-BLO-01_main
 */
function matchFileToDesigns(fileName, designs) {
  const ext = path.extname(fileName).toLowerCase();
  const rawBase = path.basename(fileName, ext).trim();
  const normBase = normalizeKey(rawBase);

  // Check if filename indicates a main preview
  const isMain = /(?:^|[_\-\s])main$/i.test(rawBase);

  // 1. Direct SKU exact match
  for (const d of designs) {
    if (d.sku && normalizeKey(d.sku) === normBase) {
      return { match: d, method: 'SKU Exact Match', confidence: 'High', isMain, suffix: '', label: d.sku };
    }
  }

  // 2. Direct Title exact match
  for (const d of designs) {
    if (d.title && normalizeKey(d.title) === normBase) {
      return { match: d, method: 'Design Title Match', confidence: 'High', isMain, suffix: '', label: d.title };
    }
  }

  // 3. Suffix match on SKU
  // Sort designs by SKU length descending so longer matching SKUs take precedence over substrings
  const sortedDesigns = [...designs].filter(d => Boolean(d.sku)).sort((a, b) => b.sku.length - a.sku.length);

  const matchedCandidates = [];
  for (const d of sortedDesigns) {
    const skuNorm = normalizeKey(d.sku);
    if (!skuNorm) continue;

    // Pattern A: SKU followed by separator (_, -, space, dot, parenthesis) and suffix
    const escapedSku = d.sku.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`^${escapedSku}[_\\-\\s\\.\\(]+([^)]+)\\)?$`, 'i');
    const m = rawBase.match(regex);
    if (m) {
      const suffix = m[1].trim();
      let label = suffix;
      if (/^\d+$/.test(suffix)) {
        label = `Part ${suffix}`;
      } else {
        label = suffix.replace(/[-_.]/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
      }
      matchedCandidates.push({
        match: d,
        method: 'SKU Suffix Match',
        confidence: 'High',
        isMain: isMain || /^main$/i.test(suffix),
        suffix,
        label
      });
      break;
    }

    // Pattern B: Normalized prefix match if separator was stripped or spaced
    if (normBase.startsWith(skuNorm) && normBase.length > skuNorm.length) {
      const remainder = normBase.slice(skuNorm.length);
      matchedCandidates.push({
        match: d,
        method: 'SKU Prefix Match',
        confidence: 'Medium',
        isMain,
        suffix: remainder,
        label: remainder.toUpperCase()
      });
      break;
    }
  }

  if (matchedCandidates.length === 1) {
    return matchedCandidates[0];
  } else if (matchedCandidates.length > 1) {
    return {
      isAmbiguous: true,
      candidates: matchedCandidates,
      method: 'Ambiguous Prefix Match',
      confidence: 'Low',
      isMain,
      label: rawBase
    };
  }

  // 4. Match numeric design ID pattern (e.g., "AED 1" or "AED_1" or "design_1")
  const idMatch = normBase.match(/^(?:aed|design)?(\d+)$/i);
  if (idMatch && idMatch[1]) {
    const numId = parseInt(idMatch[1], 10);
    const byId = designs.find(d => d.id === numId);
    if (byId) {
      return { match: byId, method: 'Design ID Match', confidence: 'Medium', isMain, suffix: '', label: byId.sku || `AED-${byId.id}` };
    }
  }

  return null;
}

// =========================================================================
// 1. MISSING FILES REPORT & CSV EXPORT
// =========================================================================

exports.getMissingFiles = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(10, parseInt(req.query.limit, 10) || 50));
    const filter = req.query.filter || 'all';
    const search = req.query.search || '';

    const { designs, pagination } = await healthCheckService.getPaginatedDesignsWithStatus({
      page,
      limit,
      filter,
      search
    });

    const summary = await healthCheckService.getScanSummary();

    res.render('admin/tools/missing-files', {
      title: 'Missing Files & Storage Diagnostics - Admin',
      designs,
      pagination,
      summary,
      currentFilter: filter,
      currentSearch: search,
      currentPage: page
    });
  } catch (err) {
    next(err);
  }
};

exports.triggerFullScan = async (req, res, next) => {
  try {
    const result = await healthCheckService.triggerBackgroundScan();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getScanStatus = async (req, res, next) => {
  try {
    const summary = await healthCheckService.getScanSummary();
    const progressPercent = summary.totalDesigns > 0
      ? Math.round((summary.scannedDesigns / summary.totalDesigns) * 100)
      : (summary.status === 'completed' ? 100 : 0);

    res.json({
      success: true,
      summary: {
        ...summary,
        progressPercent: Math.min(100, Math.max(0, progressPercent))
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.exportMissingFilesCsv = async (req, res, next) => {
  try {
    if (!db.isConnected()) await db.initPool();

    let results = [];
    try {
      const [tableCheck] = await db.query("SHOW TABLES LIKE 'file_scan_results'");
      if (tableCheck) {
        results = await db.query(`
          SELECT * FROM file_scan_results 
          WHERE image_status != 'ok' OR file_status != 'ok'
          ORDER BY design_id DESC
        `);
      }
    } catch (e) {}

    // Dynamic scan fallback if background scan hasn't run yet
    if (!results || results.length === 0) {
      const rawDesigns = await db.query(`
        SELECT 
          d.id, d.title, d.sku, d.price, d.is_active,
          c.name AS category_name,
          (SELECT di.image_url FROM design_images di WHERE di.design_id = d.id ORDER BY di.is_primary DESC, di.id ASC LIMIT 1) AS image_url,
          (SELECT df.file_path FROM design_files df WHERE df.design_id = d.id AND df.is_preview = 0 ORDER BY df.id ASC LIMIT 1) AS file_path,
          (SELECT df.file_name FROM design_files df WHERE df.design_id = d.id AND df.is_preview = 0 ORDER BY df.id ASC LIMIT 1) AS file_name
        FROM designs d
        LEFT JOIN categories c ON d.category_id = c.id
        ORDER BY d.id DESC
      `);

      results = [];
      for (const r of rawDesigns) {
        const imgStatus = await healthCheckService.checkAssetStatus(r.image_url);
        const fileStatus = await healthCheckService.checkAssetStatus(r.file_path);
        if (imgStatus !== 'ok' || fileStatus !== 'ok') {
          results.push({
            design_id: r.id,
            sku: r.sku || `AED-${r.id}`,
            title: r.title || 'Untitled',
            category_name: r.category_name || 'Uncategorized',
            price: r.price || 0,
            is_active: r.is_active,
            image_status: imgStatus,
            image_url: r.image_url,
            file_status: fileStatus,
            file_name: r.file_name,
            file_path: r.file_path
          });
        }
      }
    }

    const headers = ['Design ID', 'SKU', 'Title', 'Category', 'Price', 'Status', 'Image Status', 'Image Path', 'Machine File Status', 'File Name', 'File Path'];
    const rows = [headers.join(',')];

    for (const d of results) {
      const row = [
        d.design_id || d.id,
        `"${String(d.sku || '').replace(/"/g, '""')}"`,
        `"${String(d.title || '').replace(/"/g, '""')}"`,
        `"${String(d.category_name || '').replace(/"/g, '""')}"`,
        d.price || 0,
        d.is_active ? 'Active' : 'Inactive/Draft',
        d.image_status === 'none' ? 'No Image Uploaded' : (d.image_status === 'missing' ? 'MISSING' : 'OK'),
        `"${String(d.image_url || '').replace(/"/g, '""')}"`,
        d.file_status === 'none' ? 'No File Uploaded' : (d.file_status === 'missing' ? 'MISSING' : 'OK'),
        `"${String(d.file_name || '').replace(/"/g, '""')}"`,
        `"${String(d.file_path || '').replace(/"/g, '""')}"`
      ];
      rows.push(row.join(','));
    }

    const csvContent = rows.join('\r\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="missing-files-report-${Date.now()}.csv"`);
    return res.send(csvContent);
  } catch (err) {
    next(err);
  }
};

exports.replaceDesignFileQuick = async (req, res, next) => {
  try {
    const { designId, replaceType } = req.body;
    if (!designId || !req.file) {
      return res.status(400).json({ success: false, message: 'Missing design ID or uploaded file.' });
    }

    const file = req.file;
    const ext = path.extname(file.originalname).toLowerCase();

    if (replaceType === 'image') {
      let origMeta = null;
      try {
        origMeta = await storage.saveOriginalFile(file.path, file.originalname, file.mimetype);
      } catch (_) {}
      const savedUrl = await storage.savePublicFile(file.path, file.originalname, file.mimetype);
      
      // Update primary image in design_images
      if (db.isConnected()) {
        await db.query('UPDATE design_images SET is_primary = 0 WHERE design_id = ?', [designId]);
        await db.query(
          'INSERT INTO design_images (design_id, image_url, is_primary, display_order) VALUES (?, ?, 1, 0)',
          [designId, savedUrl]
        );
        if (origMeta) {
          try {
            await db.query(
              'UPDATE designs SET preview_original_key = ?, checksum = COALESCE(checksum, ?), original_size = COALESCE(original_size, ?), needs_reupload = 0 WHERE id = ?',
              [origMeta.storage_key, origMeta.checksum, origMeta.original_size, designId]
            );
            await db.query(
              'UPDATE design_images SET original_name = ?, original_mime_type = ?, original_size = ?, checksum = ?, original_key = ? WHERE design_id = ? AND image_url = ?',
              [origMeta.original_name, origMeta.mime_type, origMeta.original_size, origMeta.checksum, origMeta.storage_key, designId, savedUrl]
            );
          } catch (_) {}
        }
      }
      await ActivityLog.logFromReq(req, 'update', 'design', designId, `Replaced missing image for design #${designId}`);
      return res.json({ success: true, message: 'Product image successfully replaced!', newUrl: savedUrl });
    } else {
      // Machine File Replacement
      let origMeta = null;
      try {
        origMeta = await storage.saveOriginalFile(file.path, file.originalname, file.mimetype);
      } catch (_) {}
      const savedPath = await storage.savePrivateFile(file.path, file.originalname, file.mimetype);
      const fmt = ext.replace('.', '').toUpperCase() || 'ZIP';

      if (db.isConnected()) {
        // Remove old non-preview files and insert new
        await db.query('DELETE FROM design_files WHERE design_id = ? AND is_preview = 0', [designId]);
        await db.query(
          'INSERT INTO design_files (design_id, file_name, file_path, file_format, file_size, is_preview) VALUES (?, ?, ?, ?, ?, 0)',
          [designId, file.originalname, savedPath, fmt, file.size]
        );
        await db.query('UPDATE designs SET formats = ? WHERE id = ?', [fmt, designId]);
        if (origMeta) {
          try {
            await db.query(
              'UPDATE designs SET original_file_key = ?, original_name = ?, original_size = ?, checksum = ?, needs_reupload = 0 WHERE id = ?',
              [origMeta.storage_key, origMeta.original_name, origMeta.original_size, origMeta.checksum, designId]
            );
          } catch (_) {}
        }
      }
      await ActivityLog.logFromReq(req, 'update', 'design', designId, `Replaced missing design file for design #${designId}`);
      return res.json({ success: true, message: 'Machine design file successfully replaced!', newPath: savedPath });
    }
  } catch (err) {
    console.error('replaceDesignFileQuick error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// =========================================================================
// 2. BULK IMAGE RELINK
// =========================================================================

exports.getBulkImageRelink = async (req, res, next) => {
  try {
    res.render('admin/tools/bulk-image-relink', {
      title: 'Bulk Image Relink Tool - Admin',
      preview: null
    });
  } catch (err) {
    next(err);
  }
};

exports.postBulkImageRelinkPreview = async (req, res, next) => {
  try {
    const isAjax = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
    const designs = db.isConnected() ? await db.query('SELECT id, title, sku, slug FROM designs ORDER BY id ASC') : [];

    const sessionId = crypto.randomBytes(8).toString('hex');
    const sessionStaging = path.join(stagingBaseDir, `img_${sessionId}`);
    ensureDir(sessionStaging);

    const extractedFiles = [];

    // Option A: ZIP Archive uploaded
    if (req.file) {
      const zipPath = req.file.path;
      const zip = new AdmZip(zipPath);
      const entries = zip.getEntries();

      for (const entry of entries) {
        if (entry.isDirectory) continue;
        const entryExt = path.extname(entry.entryName).toLowerCase();
        if (['.jpg', '.jpeg', '.png', '.webp', '.avif'].includes(entryExt)) {
          const safeName = path.basename(entry.entryName);
          const outPath = path.join(sessionStaging, safeName);
          fs.writeFileSync(outPath, entry.getData());
          extractedFiles.push({ filename: safeName, fullPath: outPath, size: entry.header.size });
        }
      }
    }
    // Option B: Folder path specified
    else if (req.body.folder_path && req.body.folder_path.trim()) {
      const folder = path.resolve(req.body.folder_path.trim());
      if (fs.existsSync(folder) && fs.statSync(folder).isDirectory()) {
        const files = fs.readdirSync(folder);
        for (const file of files) {
          const fExt = path.extname(file).toLowerCase();
          if (['.jpg', '.jpeg', '.png', '.webp', '.avif'].includes(fExt)) {
            const src = path.join(folder, file);
            const out = path.join(sessionStaging, file);
            fs.copyFileSync(src, out);
            extractedFiles.push({ filename: file, fullPath: out, size: fs.statSync(src).size });
          }
        }
      }
    }

    if (extractedFiles.length === 0) {
      const errMsg = 'No valid preview image files (.jpg, .png, .webp) found in the ZIP or folder.';
      if (isAjax) return res.status(400).json({ success: false, message: errMsg });
      req.flash('error', errMsg);
      return res.redirect('/admin/tools/bulk-image-relink');
    }

    // Match files to designs supporting multiple preview images per design
    const matched = [];
    const unmatched = [];
    const ambiguous = [];
    const duplicates = [];
    const seenFilenamesPerDesign = new Set();

    // Group items by design to determine which image is primary:
    // First image is primary unless a filename contains '_main'
    const designGroups = new Map();

    for (const item of extractedFiles) {
      const result = matchFileToDesigns(item.filename, designs);
      if (result) {
        if (result.isAmbiguous) {
          ambiguous.push({
            filename: item.filename,
            size: item.size,
            candidates: (result.candidates || []).map(c => c.match.sku || c.match.title).join(', '),
            method: result.method
          });
        } else {
          const dId = result.match.id;
          const dedupKey = `${dId}_${item.filename.toLowerCase()}`;
          if (seenFilenamesPerDesign.has(dedupKey)) {
            duplicates.push({
              filename: item.filename,
              design: result.match,
              reason: 'Exact duplicate filename already assigned to this design'
            });
            continue;
          }
          seenFilenamesPerDesign.add(dedupKey);

          if (!designGroups.has(dId)) {
            designGroups.set(dId, []);
          }
          designGroups.get(dId).push({
            filename: item.filename,
            designId: dId,
            designTitle: result.match.title,
            designSku: result.match.sku || `AED-${dId}`,
            size: item.size,
            method: result.method,
            confidence: result.confidence,
            isExplicitMain: Boolean(result.isMain)
          });
        }
      } else {
        unmatched.push({
          filename: item.filename,
          size: item.size
        });
      }
    }

    // Resolve primary image for each design group:
    // If any filename has '_main' or isExplicitMain, that one is primary. Otherwise, first is primary.
    for (const [dId, groupItems] of designGroups.entries()) {
      const mainIdx = groupItems.findIndex(it => it.isExplicitMain);
      const primaryIndex = mainIdx !== -1 ? mainIdx : 0;

      groupItems.forEach((it, idx) => {
        matched.push({
          ...it,
          isPrimary: idx === primaryIndex,
          displayOrder: idx
        });
      });
    }

    // Save manifest in staging dir for commit step
    const manifestPath = path.join(sessionStaging, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ matched, unmatched, ambiguous, sessionStaging }), 'utf8');

    const preview = {
      sessionId,
      totalExtracted: extractedFiles.length,
      matchedCount: matched.length,
      unmatchedCount: unmatched.length,
      ambiguousCount: ambiguous.length,
      duplicatesCount: duplicates.length,
      matched,
      unmatched,
      ambiguous,
      duplicates
    };

    if (isAjax) {
      return res.json({ success: true, preview });
    }

    res.render('admin/tools/bulk-image-relink', {
      title: 'Bulk Image Relink Preview - Admin',
      preview
    });
  } catch (err) {
    next(err);
  }
};

exports.postBulkImageRelinkCommit = async (req, res, next) => {
  try {
    const { sessionId, mode } = req.body;
    const relinkMode = mode === 'replace' ? 'replace' : 'append';

    if (!sessionId) {
      return res.status(400).json({ success: false, message: 'Invalid session ID for relink commit.' });
    }

    const sessionStaging = path.join(stagingBaseDir, `img_${sessionId}`);
    const manifestPath = path.join(sessionStaging, 'manifest.json');

    if (!fs.existsSync(manifestPath)) {
      return res.status(404).json({ success: false, message: 'Relink staging session expired or not found. Please re-run preview.' });
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const matched = manifest.matched || [];

    if (db.isConnected() && relinkMode === 'replace') {
      const affectedDesignIds = [...new Set(matched.map(m => m.designId))];
      for (const dId of affectedDesignIds) {
        await db.query('DELETE FROM design_images WHERE design_id = ?', [dId]);
        await db.query("DELETE FROM design_files WHERE design_id = ? AND file_kind = 'image'", [dId]);
      }
    }

    let successCount = 0;
    for (const item of matched) {
      const filePath = path.join(sessionStaging, item.filename);
      if (fs.existsSync(filePath)) {
        // Save to persistent public preview storage
        const ext = path.extname(item.filename).toLowerCase();
        const mimeType = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
        const savedUrl = await storage.savePublicFile(filePath, item.filename, mimeType);
        const fileStat = fs.statSync(filePath);
        const fileHash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

        if (db.isConnected()) {
          // If this image is primary, clear previous primary flags for the design
          if (item.isPrimary) {
            await db.query('UPDATE design_images SET is_primary = 0 WHERE design_id = ?', [item.designId]);
            await db.query("UPDATE design_files SET is_primary_preview = 0 WHERE design_id = ? AND file_kind = 'image'", [item.designId]);
          }

          // Insert into design_images
          await db.query(
            'INSERT INTO design_images (design_id, image_url, is_primary, display_order) VALUES (?, ?, ?, ?)',
            [item.designId, savedUrl, item.isPrimary ? 1 : 0, item.displayOrder || 0]
          );

          // Also mirror in design_files for unified multi-file catalog
          await db.query(
            `INSERT INTO design_files 
              (design_id, file_kind, label, original_name, storage_key, mime_type, file_size, checksum_sha256, sort_order, is_primary_preview, file_name, file_path, file_format, is_preview) 
             VALUES (?, 'image', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              item.designId,
              item.isPrimary ? 'Main Preview' : 'Gallery Preview',
              item.filename,
              savedUrl,
              mimeType,
              fileStat.size,
              fileHash,
              item.displayOrder || 0,
              item.isPrimary ? 1 : 0,
              item.filename,
              savedUrl,
              ext.replace('.', '').toUpperCase(),
            ]
          );
        }
        successCount++;
      }
    }

    // Clean up staging session
    try {
      fs.rmSync(sessionStaging, { recursive: true, force: true });
    } catch (e) {}

    await ActivityLog.logFromReq(req, 'bulk_relink', 'design', null, `Bulk relinked ${successCount} images to products (Mode: ${relinkMode}).`);

    const msg = `Successfully relinked ${successCount} product preview images to their matching designs!`;
    const isAjax = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
    if (isAjax) {
      return res.json({ success: true, message: msg, relinkedCount: successCount });
    }

    req.flash('success', msg);
    res.redirect('/admin/tools/missing-files');
  } catch (err) {
    next(err);
  }
};

// =========================================================================
// 3. BULK MACHINE FILE RELINK
// =========================================================================

exports.getBulkFileRelink = async (req, res, next) => {
  try {
    res.render('admin/tools/bulk-file-relink', {
      title: 'Bulk Machine File Relink Tool - Admin',
      preview: null
    });
  } catch (err) {
    next(err);
  }
};

exports.postBulkFileRelinkPreview = async (req, res, next) => {
  try {
    const isAjax = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
    const designs = db.isConnected() ? await db.query('SELECT id, title, sku, slug FROM designs ORDER BY id ASC') : [];
    const shouldUnpackInnerZip = req.body.unpack_zip === '1' || req.body.unpack_zip === 'true' || req.body.unpack_zip === true;

    const sessionId = crypto.randomBytes(8).toString('hex');
    const sessionStaging = path.join(stagingBaseDir, `file_${sessionId}`);
    ensureDir(sessionStaging);

    const extractedFiles = [];
    const validMachineExts = ['.dst', '.pes', '.jef', '.exp', '.zip', '.rar'];
    const forbiddenExts = ['.exe', '.php', '.js', '.sh', '.bat', '.cmd', '.vbs', '.py'];

    function safeExtractBuffer(filename, buffer) {
      const ext = path.extname(filename).toLowerCase();
      if (forbiddenExts.includes(ext)) return;
      const safeName = path.basename(filename);
      const outPath = path.join(sessionStaging, safeName);
      fs.writeFileSync(outPath, buffer);
      extractedFiles.push({ filename: safeName, fullPath: outPath, size: buffer.length, ext });
    }

    if (req.file) {
      const zipPath = req.file.path;
      const zip = new AdmZip(zipPath);
      const entries = zip.getEntries();

      for (const entry of entries) {
        if (entry.isDirectory) continue;
        if (entry.entryName.includes('..')) continue; // Zip-Slip guard
        const entryExt = path.extname(entry.entryName).toLowerCase();

        // If inner file is a ZIP and admin requested safe unpack into separate files:
        if (shouldUnpackInnerZip && entryExt === '.zip') {
          try {
            const innerZip = new AdmZip(entry.getData());
            const innerEntries = innerZip.getEntries();
            for (const inEntry of innerEntries) {
              if (inEntry.isDirectory) continue;
              if (inEntry.entryName.includes('..')) continue;
              const inExt = path.extname(inEntry.entryName).toLowerCase();
              if (validMachineExts.includes(inExt)) {
                safeExtractBuffer(inEntry.entryName, inEntry.getData());
              }
            }
          } catch (unpackErr) {
            console.warn(`[Bulk Relink] Inner ZIP unpack warning for ${entry.entryName}:`, unpackErr.message);
            // Fall back to keeping the archive itself
            safeExtractBuffer(entry.entryName, entry.getData());
          }
        } else if (validMachineExts.includes(entryExt)) {
          safeExtractBuffer(entry.entryName, entry.getData());
        }
      }
    } else if (req.body.folder_path && req.body.folder_path.trim()) {
      const folder = path.resolve(req.body.folder_path.trim());
      if (fs.existsSync(folder) && fs.statSync(folder).isDirectory()) {
        const files = fs.readdirSync(folder);
        for (const file of files) {
          const fExt = path.extname(file).toLowerCase();
          if (validMachineExts.includes(fExt)) {
            const src = path.join(folder, file);
            if (shouldUnpackInnerZip && fExt === '.zip') {
              try {
                const innerZip = new AdmZip(src);
                for (const inEntry of innerZip.getEntries()) {
                  if (inEntry.isDirectory || inEntry.entryName.includes('..')) continue;
                  const inExt = path.extname(inEntry.entryName).toLowerCase();
                  if (validMachineExts.includes(inExt)) {
                    safeExtractBuffer(inEntry.entryName, inEntry.getData());
                  }
                }
              } catch {
                safeExtractBuffer(file, fs.readFileSync(src));
              }
            } else {
              safeExtractBuffer(file, fs.readFileSync(src));
            }
          }
        }
      }
    }

    if (extractedFiles.length === 0) {
      const errMsg = 'No valid machine files (.dst, .pes, .jef, .exp, .zip, .rar) found in the ZIP or folder.';
      if (isAjax) return res.status(400).json({ success: false, message: errMsg });
      req.flash('error', errMsg);
      return res.redirect('/admin/tools/bulk-file-relink');
    }

    const matched = [];
    const unmatched = [];
    const ambiguous = [];
    const duplicates = [];
    const seenFilesPerDesign = new Set();
    const orderPerDesign = new Map();

    for (const item of extractedFiles) {
      const result = matchFileToDesigns(item.filename, designs);
      if (result) {
        if (result.isAmbiguous) {
          ambiguous.push({
            filename: item.filename,
            size: item.size,
            candidates: (result.candidates || []).map(c => c.match.sku || c.match.title).join(', '),
            method: result.method
          });
        } else {
          const dId = result.match.id;
          const dedupKey = `${dId}_${item.filename.toLowerCase()}`;
          if (seenFilesPerDesign.has(dedupKey)) {
            duplicates.push({
              filename: item.filename,
              design: result.match,
              reason: 'Exact duplicate filename already staged for this design'
            });
            continue;
          }
          seenFilesPerDesign.add(dedupKey);

          const currentOrder = orderPerDesign.get(dId) || 0;
          orderPerDesign.set(dId, currentOrder + 1);

          matched.push({
            filename: item.filename,
            designId: dId,
            designTitle: result.match.title,
            designSku: result.match.sku || `AED-${dId}`,
            format: item.ext.replace('.', '').toUpperCase(),
            size: item.size,
            method: result.method,
            confidence: result.confidence,
            label: result.label || result.match.sku || item.filename,
            sortOrder: currentOrder
          });
        }
      } else {
        unmatched.push({
          filename: item.filename,
          size: item.size
        });
      }
    }

    const manifestPath = path.join(sessionStaging, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ matched, unmatched, ambiguous, sessionStaging }), 'utf8');

    const preview = {
      sessionId,
      totalExtracted: extractedFiles.length,
      matchedCount: matched.length,
      unmatchedCount: unmatched.length,
      ambiguousCount: ambiguous.length,
      duplicatesCount: duplicates.length,
      matched,
      unmatched,
      ambiguous,
      duplicates
    };

    if (isAjax) {
      return res.json({ success: true, preview });
    }

    res.render('admin/tools/bulk-file-relink', {
      title: 'Bulk File Relink Preview - Admin',
      preview
    });
  } catch (err) {
    next(err);
  }
};

exports.postBulkFileRelinkCommit = async (req, res, next) => {
  try {
    const { sessionId, mode } = req.body;
    const relinkMode = mode === 'replace' ? 'replace' : 'append';

    if (!sessionId) {
      return res.status(400).json({ success: false, message: 'Invalid session ID for file relink commit.' });
    }

    const sessionStaging = path.join(stagingBaseDir, `file_${sessionId}`);
    const manifestPath = path.join(sessionStaging, 'manifest.json');

    if (!fs.existsSync(manifestPath)) {
      return res.status(404).json({ success: false, message: 'Relink staging session expired or not found. Please re-run preview.' });
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const matched = manifest.matched || [];

    if (db.isConnected() && relinkMode === 'replace') {
      const affectedDesignIds = [...new Set(matched.map(m => m.designId))];
      for (const dId of affectedDesignIds) {
        await db.query("DELETE FROM design_files WHERE design_id = ? AND (file_kind != 'image' OR is_preview = 0)", [dId]);
      }
    }

    let successCount = 0;
    const formatsPerDesign = new Map();

    for (const item of matched) {
      const filePath = path.join(sessionStaging, item.filename);
      if (fs.existsSync(filePath)) {
        const fileExt = path.extname(item.filename).toLowerCase();
        let mimeType = 'application/octet-stream';
        if (fileExt === '.zip') mimeType = 'application/zip';
        else if (fileExt === '.rar') mimeType = 'application/x-rar-compressed';
        else if (fileExt === '.dst') mimeType = 'application/x-tajima-dst';
        else if (fileExt === '.pes') mimeType = 'application/x-brother-pes';
        else if (fileExt === '.jef') mimeType = 'application/x-janome-jef';
        else if (fileExt === '.exp') mimeType = 'application/x-melco-exp';

        // Save to private persistent storage outside deploy directory
        const savedPath = await storage.savePrivateFile(filePath, item.filename, mimeType);
        const fmt = item.format || fileExt.replace('.', '').toUpperCase() || 'ZIP';
        const fileStat = fs.statSync(filePath);
        const fileHash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

        if (db.isConnected()) {
          // If appending, determine next sort_order
          let sortOrder = item.sortOrder || 0;
          if (relinkMode === 'append') {
            const [orderRow] = await db.query(
              'SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM design_files WHERE design_id = ?',
              [item.designId]
            );
            sortOrder = (orderRow ? orderRow.max_order : -1) + 1;
          }

          await db.query(
            `INSERT INTO design_files 
              (design_id, file_kind, label, original_name, storage_key, mime_type, file_size, checksum_sha256, sort_order, is_primary_preview, file_name, file_path, file_format, is_preview) 
             VALUES (?, 'machine', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0)`,
            [
              item.designId,
              item.label || item.filename,
              item.filename,
              savedPath,
              mimeType,
              fileStat.size,
              fileHash,
              sortOrder,
              item.filename,
              savedPath,
              fmt
            ]
          );

          if (!formatsPerDesign.has(item.designId)) {
            formatsPerDesign.set(item.designId, new Set());
          }
          formatsPerDesign.get(item.designId).add(fmt);
        }
        successCount++;
      }
    }

    // Update formats in designs table
    if (db.isConnected()) {
      for (const [dId, fmtSet] of formatsPerDesign.entries()) {
        const [existing] = await db.query('SELECT formats FROM designs WHERE id = ?', [dId]);
        const prevFmts = (existing && existing.formats) ? existing.formats.split(',').map(s => s.trim().toUpperCase()) : [];
        const combined = [...new Set([...prevFmts, ...Array.from(fmtSet)])].filter(Boolean).join(', ');
        if (combined) {
          await db.query('UPDATE designs SET formats = ? WHERE id = ?', [combined, dId]);
        }
      }
    }

    try {
      fs.rmSync(sessionStaging, { recursive: true, force: true });
    } catch (e) {}

    await ActivityLog.logFromReq(req, 'bulk_file_relink', 'design', null, `Bulk relinked ${successCount} machine files to products (Mode: ${relinkMode}).`);

    const msg = `Successfully relinked ${successCount} machine design files to their matching products!`;
    const isAjax = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
    if (isAjax) {
      return res.json({ success: true, message: msg, relinkedCount: successCount });
    }

    req.flash('success', msg);
    res.redirect('/admin/tools/missing-files');
  } catch (err) {
    next(err);
  }
};

/**
 * CSV Export for Bulk File Relink Report
 * GET /admin/tools/bulk-file-relink/export-report
 */
exports.getBulkFileRelinkExport = async (req, res, next) => {
  try {
    const { sessionId } = req.query;
    if (!sessionId) {
      return res.status(400).send('Session ID required.');
    }
    const sessionStaging = path.join(stagingBaseDir, `file_${sessionId}`);
    const manifestPath = path.join(sessionStaging, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return res.status(404).send('Session report not found or expired.');
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const matched = manifest.matched || [];
    const unmatched = manifest.unmatched || [];
    const ambiguous = manifest.ambiguous || [];

    const headers = ['Status', 'Filename', 'Matched SKU', 'Target Design Title', 'Design ID', 'Format', 'File Size (Bytes)', 'Confidence', 'Match Rule', 'Assigned Label'];
    const rows = [headers.join(',')];

    for (const m of matched) {
      rows.push([
        'MATCHED',
        `"${String(m.filename || '').replace(/"/g, '""')}"`,
        `"${String(m.designSku || '').replace(/"/g, '""')}"`,
        `"${String(m.designTitle || '').replace(/"/g, '""')}"`,
        m.designId,
        m.format || 'ZIP',
        m.size || 0,
        m.confidence || 'High',
        `"${String(m.method || '').replace(/"/g, '""')}"`,
        `"${String(m.label || '').replace(/"/g, '""')}"`
      ].join(','));
    }

    for (const a of ambiguous) {
      rows.push([
        'AMBIGUOUS',
        `"${String(a.filename || '').replace(/"/g, '""')}"`,
        `"Possible: ${String(a.candidates || '').replace(/"/g, '""')}"`,
        '',
        '',
        '',
        a.size || 0,
        'Low',
        'Ambiguous Suffix/Prefix Match',
        ''
      ].join(','));
    }

    for (const u of unmatched) {
      rows.push([
        'UNMATCHED',
        `"${String(u.filename || '').replace(/"/g, '""')}"`,
        '',
        '',
        '',
        '',
        u.size || 0,
        'None',
        'No matching design SKU or Title',
        ''
      ].join(','));
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="bulk-file-relink-report-${Date.now()}.csv"`);
    return res.send(rows.join('\r\n'));
  } catch (err) {
    next(err);
  }
};

/**
 * CSV Export for Bulk Image Relink Report
 * GET /admin/tools/bulk-image-relink/export-report
 */
exports.getBulkImageRelinkExport = async (req, res, next) => {
  try {
    const { sessionId } = req.query;
    if (!sessionId) {
      return res.status(400).send('Session ID required.');
    }
    const sessionStaging = path.join(stagingBaseDir, `img_${sessionId}`);
    const manifestPath = path.join(sessionStaging, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return res.status(404).send('Session report not found or expired.');
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const matched = manifest.matched || [];
    const unmatched = manifest.unmatched || [];
    const ambiguous = manifest.ambiguous || [];

    const headers = ['Status', 'Filename', 'Matched SKU', 'Target Design Title', 'Design ID', 'Is Primary', 'File Size (Bytes)', 'Confidence', 'Match Rule'];
    const rows = [headers.join(',')];

    for (const m of matched) {
      rows.push([
        'MATCHED',
        `"${String(m.filename || '').replace(/"/g, '""')}"`,
        `"${String(m.designSku || '').replace(/"/g, '""')}"`,
        `"${String(m.designTitle || '').replace(/"/g, '""')}"`,
        m.designId,
        m.isPrimary ? 'YES (Primary)' : 'NO (Gallery)',
        m.size || 0,
        m.confidence || 'High',
        `"${String(m.method || '').replace(/"/g, '""')}"`
      ].join(','));
    }

    for (const a of ambiguous) {
      rows.push([
        'AMBIGUOUS',
        `"${String(a.filename || '').replace(/"/g, '""')}"`,
        `"Possible: ${String(a.candidates || '').replace(/"/g, '""')}"`,
        '',
        '',
        '',
        a.size || 0,
        'Low',
        'Ambiguous Suffix/Prefix Match'
      ].join(','));
    }

    for (const u of unmatched) {
      rows.push([
        'UNMATCHED',
        `"${String(u.filename || '').replace(/"/g, '""')}"`,
        '',
        '',
        '',
        '',
        u.size || 0,
        'None',
        'No matching design SKU or Title'
      ].join(','));
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="bulk-image-relink-report-${Date.now()}.csv"`);
    return res.send(rows.join('\r\n'));
  } catch (err) {
    next(err);
  }
};

// =========================================================================
// 4. BACKUP & HEALTH DASHBOARD
// =========================================================================

exports.getBackupPage = async (req, res, next) => {
  try {
    ensureDir(backupsDir);
    const files = fs.readdirSync(backupsDir)
      .filter(f => f.endsWith('.zip') || f.endsWith('.sql') || f.endsWith('.csv'))
      .map(f => {
        const full = path.join(backupsDir, f);
        const stat = fs.statSync(full);
        return {
          filename: f,
          sizeMb: (stat.size / (1024 * 1024)).toFixed(2),
          createdAt: stat.mtime
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);

    const health = await healthCheckService.runHealthScan();

    res.render('admin/tools/backup', {
      title: 'Backups & Storage Health - Admin',
      backups: files,
      health,
      storageDriver: storage.getStorageDriver(),
      uploadsDir: storage.getUploadsDir()
    });
  } catch (err) {
    next(err);
  }
};

exports.postRunBackup = async (req, res, next) => {
  try {
    const result = await runBackup();
    await ActivityLog.logFromReq(req, 'backup', 'system', null, `Created manual system backup: ${result.filename}`);

    const isAjax = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
    if (isAjax) {
      return res.json({ success: true, message: 'Backup created successfully!', backup: result });
    }

    req.flash('success', `Backup archive "${result.filename}" (${result.sizeMb} MB) created successfully!`);
    res.redirect('/admin/tools/backup');
  } catch (err) {
    next(err);
  }
};

exports.downloadBackup = async (req, res, next) => {
  try {
    const filename = req.params.filename;
    // Security check to avoid path traversal
    const safeName = path.basename(filename);
    const targetPath = path.join(backupsDir, safeName);

    if (!fs.existsSync(targetPath)) {
      req.flash('error', 'Backup archive requested does not exist.');
      return res.redirect('/admin/tools/backup');
    }

    return res.download(targetPath, safeName);
  } catch (err) {
    next(err);
  }
};

exports.postRestoreBackup = async (req, res, next) => {
  try {
    const { filename, password } = req.body;
    if (!filename || !password) {
      req.flash('error', 'Backup filename and admin password are required.');
      return res.redirect('/admin/tools/backup');
    }
    const AdminResetService = require('../../services/adminResetService');
    const result = await AdminResetService.restoreBackup(filename, req.user, password);
    req.flash('success', result.message || 'Database restored successfully!');
    res.redirect('/admin/tools/backup');
  } catch (err) {
    req.flash('error', `Restore failed: ${err.message}`);
    res.redirect('/admin/tools/backup');
  }
};

/**
 * System & Database Schema Health Dashboard
 * GET /admin/tools/system-health
 */
exports.getSystemHealth = async (req, res, next) => {
  try {
    const health = await checkSystemHealth();
    if (req.app) {
      if (health.isHealthy) {
        req.app.locals.schemaAlert = { isHealthy: true, missingTables: [], missingColumns: [], missingSummary: '' };
      } else {
        try {
          const schemaStatus = await checkSchemaSafetyOnStartup();
          req.app.locals.schemaAlert = schemaStatus;
        } catch (sErr) {}
      }
    }
    const { getRateLimitStatus } = require('../../middleware/rateLimiters');
    const rateLimitStatus = getRateLimitStatus(req);
    const storageStatus = storage.getStorageStatus ? storage.getStorageStatus() : { uploadsDir: storage.getUploadsDir(), isWritable: true };
    const poolStatus = typeof db.getPoolStatus === 'function' ? db.getPoolStatus() : null;
    const { getRunnerStatus } = require('../../services/migrationRunner');
    const runnerStatus = typeof getRunnerStatus === 'function' ? getRunnerStatus() : null;
    const memUsage = process.memoryUsage();

    res.render('admin/tools/system-health', {
      title: 'Database & System Health - Admin',
      health,
      rateLimitStatus,
      storageStatus,
      poolStatus,
      runnerStatus,
      uptime: Math.floor(process.uptime()),
      systemState: (req.app && req.app.locals.systemState) || 'ready',
      memory: {
        rssMb: Math.round(memUsage.rss / 1024 / 1024),
        heapUsedMb: Math.round(memUsage.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(memUsage.heapTotal / 1024 / 1024)
      },
      sessionStoreType: 'express-mysql-session',
      page: 'system-health'
    });
  } catch (err) {
    console.error('❌ [getSystemHealth Controller Error]:', err);
    const { getRateLimitStatus } = require('../../middleware/rateLimiters');
    const rateLimitStatus = getRateLimitStatus(req);

    res.status(500).render('admin/tools/system-health', {
      title: 'Database & System Health - Admin',
      health: {
        connected: false,
        error: 'A database inspection error occurred. Detailed error logged to server console.',
        tables: [],
        missingTables: [],
        missingColumns: [],
        stats: { totalExpectedTables: 0, existingTablesCount: 0, missingTablesCount: 0, totalExpectedColumns: 0, existingColumnsCount: 0, missingColumnsCount: 0, healthPercentage: 0 },
        isHealthy: false
      },
      rateLimitStatus,
      page: 'system-health'
    });
  }
};

/**
 * Run Pending Database Migrations from UI
 * POST /admin/tools/system-health/migrate
 */
exports.postRunMigrations = async (req, res, next) => {
  try {
    console.log('[Admin Tools] Manual migration execution triggered by admin user');
    const result = await runPendingMigrations({ silent: false });
    await ActivityLog.logFromReq(req, 'migrate', 'system', null, `Executed database migrations (${result.appliedCount} applied)`);

    // Refresh schema alert
    if (req.app) {
      try {
        const schemaStatus = await checkSchemaSafetyOnStartup();
        req.app.locals.schemaAlert = schemaStatus;
      } catch (sErr) {}
    }

    const isAjax = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
    if (isAjax) {
      return res.json({
        success: true,
        message: result.appliedCount === 0 
          ? 'Database schema is already up to date! Zero pending migrations.' 
          : `Successfully applied ${result.appliedCount} migration(s)!`,
        result
      });
    }

    if (result.failedCount > 0) {
      const failSummary = result.failedFiles.map(f => `${f.file}: ${f.error}`).join('; ');
      req.flash('error', `Migration warning: ${failSummary}`);
    } else if (result.appliedCount === 0) {
      req.flash('info', 'Database schema is already up to date. All migrations have been applied.');
    } else {
      req.flash('success', `Successfully applied ${result.appliedCount} new database migration(s)!`);
    }
    res.redirect('/admin/tools/system-health');
  } catch (err) {
    // Log real cause in server logs, show user-friendly message in UI
    console.error('❌ [Admin Tools] Error during manual migration run:', err);
    const isAjax = req.xhr || (req.headers.accept && req.headers.accept.includes('json'));
    if (isAjax) {
      return res.status(500).json({
        success: false,
        message: 'Database migration failed. Please check the server error logs for full details.'
      });
    }
    req.flash('error', 'Migration operation could not be completed. The error has been logged for system diagnosis.');
    res.redirect('/admin/tools/system-health');
  }
};

/**
 * Download production_sync.sql file
 * GET /admin/tools/system-health/download-sync-sql
 */
exports.downloadProductionSyncSql = async (req, res, next) => {
  try {
    const syncSqlPath = path.resolve(__dirname, '../../migrations/production_sync.sql');
    if (!fs.existsSync(syncSqlPath)) {
      req.flash('error', 'production_sync.sql file is not present on server.');
      return res.redirect('/admin/tools/system-health');
    }
    res.download(syncSqlPath, 'production_sync.sql');
  } catch (err) {
    console.error('[downloadProductionSyncSql Error]:', err);
    next(err);
  }
};

// =========================================================================
// 5. BULK PRICE UPDATE HISTORY & AUDIT
// =========================================================================

/**
 * Render Price Update History page
 * GET /admin/tools/price-history
 */
exports.getPriceHistory = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = 15;
    const history = await bulkPriceService.getHistory({ page, limit });

    res.render('admin/tools/price-history', {
      title: 'Price Update History - Admin Tools',
      logs: history.logs,
      total: history.total,
      totalPages: history.totalPages,
      currentPage: history.currentPage
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get details of a single price update log (JSON)
 * GET /admin/tools/price-history/:id
 */
exports.getPriceHistoryDetail = async (req, res, next) => {
  try {
    const { id } = req.params;
    const detail = await bulkPriceService.getHistoryDetail(id);
    res.json({ success: true, ...detail });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || 'Unable to retrieve price update details.' });
  }
};

/**
 * Undo / Revert a past price update
 * POST /admin/tools/price-history/undo/:id
 */
exports.undoPriceHistory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const force = Boolean(req.body && req.body.force);
    const result = await bulkPriceService.undoPriceUpdate(id, req.user, force);
    res.json(result);
  } catch (err) {
    console.error('undoPriceHistory error:', err);
    res.status(500).json({ success: false, message: err.message || 'Unable to revert price update.' });
  }
};

/**
 * Download CSV export of a price update log
 * GET /admin/tools/price-history/download/:id
 */
exports.downloadPriceHistoryCsv = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { filename, csv } = await bulkPriceService.exportHistoryCsv(id);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    console.error('downloadPriceHistoryCsv error:', err);
    req.flash('error', err.message || 'Unable to download price update CSV.');
    res.redirect('/admin/tools/price-history');
  }
};

// =========================================================================
// 6. BULK STITCH COUNT UPDATE HISTORY & AUDIT
// =========================================================================

/**
 * Render Stitch Update History page
 * GET /admin/tools/stitch-history
 */
exports.getStitchHistory = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = 15;
    const history = await bulkStitchService.getHistory({ page, limit });

    res.render('admin/tools/stitch-history', {
      title: 'Stitch Update History - Admin Tools',
      logs: history.logs,
      total: history.pagination ? history.pagination.totalLogs : 0,
      totalPages: history.pagination ? history.pagination.totalPages : 1,
      currentPage: history.pagination ? history.pagination.currentPage : 1
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Get details of a single stitch update log (JSON)
 * GET /admin/tools/stitch-history/:id
 */
exports.getStitchHistoryDetail = async (req, res, next) => {
  try {
    const { id } = req.params;
    const detail = await bulkStitchService.getHistoryDetail(id);
    if (!detail) {
      return res.status(404).json({ success: false, message: 'Stitch update log not found.' });
    }
    res.json({ success: true, ...detail });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || 'Unable to retrieve stitch update details.' });
  }
};

/**
 * Undo / Revert a past stitch update
 * POST /admin/tools/stitch-history/undo/:id
 */
exports.undoStitchHistory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await bulkStitchService.undoStitchUpdate(id, req.user);
    res.json(result);
  } catch (err) {
    console.error('undoStitchHistory error:', err);
    res.status(500).json({ success: false, message: err.message || 'Unable to revert stitch update.' });
  }
};

/**
 * Download CSV export of a stitch update log
 * GET /admin/tools/stitch-history/download/:id
 */
exports.downloadStitchHistoryCsv = async (req, res, next) => {
  try {
    const { id } = req.params;
    const csv = await bulkStitchService.exportHistoryCsv(id);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="stitch_update_log_${id}.csv"`);
    res.send(csv);
  } catch (err) {
    console.error('downloadStitchHistoryCsv error:', err);
    req.flash('error', err.message || 'Unable to download stitch update CSV.');
    res.redirect('/admin/tools/stitch-history');
  }
};
// =========================================================================
// 7. REMOVE DUPLICATE FILES & IMAGES TOOL
// =========================================================================

const duplicateFilesService = require('../../services/duplicateFilesService');

/**
 * Render Remove Duplicate Files page with Dry-Run report
 * GET /admin/tools/duplicate-files
 */
exports.getDuplicateFiles = async (req, res, next) => {
  try {
    const report = await duplicateFilesService.getDryRunReport();
    const cleanups = duplicateFilesService.listCleanups();

    res.render('admin/tools/duplicate-files', {
      title: 'Remove Duplicate Files - Admin',
      report,
      cleanups,
      csrfToken: req.csrfToken ? req.csrfToken() : '',
      messages: {
        success: req.flash('success')[0],
        error: req.flash('error')[0]
      }
    });
  } catch (err) {
    console.error('getDuplicateFiles error:', err);
    next(err);
  }
};

/**
 * Execute cleanup of duplicate files & images with backup & undo support
 * POST /admin/tools/duplicate-files/clean
 */
exports.cleanDuplicateFiles = async (req, res, next) => {
  try {
    const result = await duplicateFilesService.cleanDuplicates({
      adminId: req.user ? req.user.id : null,
      adminEmail: req.user ? req.user.email : 'admin'
    });

    req.flash('success', result.message);
    res.redirect('/admin/tools/duplicate-files');
  } catch (err) {
    console.error('cleanDuplicateFiles error:', err);
    req.flash('error', err.message || 'Unable to clean duplicates.');
    res.redirect('/admin/tools/duplicate-files');
  }
};

/**
 * Revert / Undo a Duplicate Cleanup within 7 days
 * POST /admin/tools/duplicate-files/undo/:backupFileName
 */
exports.undoDuplicateFiles = async (req, res, next) => {
  try {
    const { backupFileName } = req.params;
    const result = await duplicateFilesService.undoCleanup(backupFileName);

    req.flash('success', result.message);
    res.redirect('/admin/tools/duplicate-files');
  } catch (err) {
    console.error('undoDuplicateFiles error:', err);
    req.flash('error', err.message || 'Unable to undo cleanup.');
    res.redirect('/admin/tools/duplicate-files');
  }
};

const brokenImageService = require('../../services/brokenImageService');

/**
 * Dry-Run scan for broken and duplicate image rows
 * GET /admin/tools/missing-files/clean-broken-images/dry-run
 */
exports.getBrokenImagesDryRun = async (req, res, next) => {
  try {
    const dryRun = await brokenImageService.getBrokenImageRowsDryRun();
    const phpMyAdminSql = brokenImageService.generatePhpMyAdminSql(
      dryRun.brokenRows.map(r => r.id),
      dryRun.duplicateRows.map(r => r.id)
    );
    res.json({
      success: true,
      summary: dryRun.summary,
      brokenRows: dryRun.brokenRows.slice(0, 100),
      duplicateRows: dryRun.duplicateRows.slice(0, 100),
      brokenPreviewFiles: dryRun.brokenPreviewFiles.slice(0, 100),
      phpMyAdminSql
    });
  } catch (err) {
    console.error('getBrokenImagesDryRun error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Execute cleanup of broken & duplicate design_images rows
 * POST /admin/tools/missing-files/clean-broken-images
 */
exports.cleanBrokenImageRows = async (req, res, next) => {
  try {
    const result = await brokenImageService.removeBrokenImageRows();
    if (result.removedCount > 0) {
      await ActivityLog.log({
        action: 'clean_broken_image_rows',
        entity: 'design_images',
        entityId: null,
        details: {
          removedCount: result.removedCount,
          backupFile: result.backupFile
        },
        adminId: req.user ? req.user.id : null,
        adminEmail: req.user ? req.user.email : 'admin'
      });
    }
    res.json(result);
  } catch (err) {
    console.error('cleanBrokenImageRows error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Download phpMyAdmin SQL script
 * GET /admin/tools/missing-files/clean-broken-images/download-sql
 */
exports.downloadCleanBrokenImagesSql = async (req, res, next) => {
  try {
    const dryRun = await brokenImageService.getBrokenImageRowsDryRun();
    const sql = brokenImageService.generatePhpMyAdminSql(
      dryRun.brokenRows.map(r => r.id),
      dryRun.duplicateRows.map(r => r.id)
    );
    const filename = `clean_broken_design_images_${Date.now()}.sql`;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(sql);
  } catch (err) {
    console.error('downloadCleanBrokenImagesSql error:', err);
    res.status(500).send('Error generating SQL: ' + err.message);
  }
};

/**
 * GET /admin/tools/regenerate-previews
 * Previews regeneration management page
 */
/**
 * Resolves an authentic, un-watermarked original source image for a design.
 * Checks:
 * 1. design_images.original_key
 * 2. design.original_image_url / design.original_key
 * 3. storage.getOriginalsDir() (UPLOAD_DIR/private/originals/)
 * 4. Authentic un-watermarked files in design_files or temp folders
 * NEVER returns existing watermarked preview files in /public/uploads/previews/.
 */
async function findCleanOriginalForDesign(design) {
  if (!design) return null;

  // 1. Check original_key on design_images
  if (db.isConnected()) {
    try {
      const imgRows = await db.query(
        'SELECT original_key FROM design_images WHERE design_id = ? AND original_key IS NOT NULL AND original_key != "" ORDER BY is_primary DESC, id ASC',
        [design.id]
      );
      if (imgRows && imgRows.length > 0) {
        for (const row of imgRows) {
          const testP = storage.resolveFilePath(row.original_key);
          if (testP && fs.existsSync(testP)) return testP;
        }
      }
    } catch (_) {}
  }

  // 2. Check original_image_url or original_key on root design
  const candidateKey = design.original_image_url || design.original_key;
  if (candidateKey) {
    const testP = storage.resolveFilePath(candidateKey);
    if (testP && fs.existsSync(testP)) return testP;
  }

  // 3. Check storage.getOriginalsDir() (UPLOAD_DIR/private/originals/)
  const originalsDir = storage.getOriginalsDir();
  if (fs.existsSync(originalsDir)) {
    const cleanSku = (design.sku || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const cleanSlug = (design.slug || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const designIdStr = String(design.id);

    try {
      const files = fs.readdirSync(originalsDir);
      for (const f of files) {
        const lower = f.toLowerCase();
        if ((cleanSku && lower.includes(cleanSku.toLowerCase())) ||
            (cleanSlug && lower.includes(cleanSlug.toLowerCase())) ||
            lower.includes(`_${designIdStr}_`) || lower.startsWith(`${designIdStr}_`)) {
          const fullP = path.join(originalsDir, f);
          if (fs.existsSync(fullP)) return fullP;
        }
      }
    } catch (_) {}
  }

  // 4. Check images array in design object (for fallback store)
  if (design.images && Array.isArray(design.images)) {
    for (const img of design.images) {
      if (img && img.original_key) {
        const testP = storage.resolveFilePath(img.original_key);
        if (testP && fs.existsSync(testP)) return testP;
      }
    }
  }

  // 5. Check un-watermarked source files in design_files table (outside previews folder)
  if (db.isConnected()) {
    try {
      const fileRows = await db.query(
        "SELECT file_path FROM design_files WHERE design_id = ? AND is_preview = 0 AND (file_kind = 'image' OR UPPER(file_format) IN ('PNG','JPG','JPEG','WEBP')) ORDER BY id ASC",
        [design.id]
      );
      if (fileRows && fileRows.length > 0) {
        for (const row of fileRows) {
          if (row.file_path && !row.file_path.includes('/previews/')) {
            const testP = storage.resolveFilePath(row.file_path);
            if (testP && fs.existsSync(testP)) return testP;
          }
        }
      }
    } catch (_) {}
  }

  // Strictly return null if only watermarked preview files exist
  return null;
}

/**
 * Retires an old preview file by archiving it to storage_private/backups/retired_previews/
 * Kept for 7 days for undo safety.
 */
async function retireOldPreviewFile(oldPreviewUrl) {
  if (!oldPreviewUrl || typeof oldPreviewUrl !== 'string') return;
  if (oldPreviewUrl.includes('placeholder-preview')) return;

  try {
    const cleanUrl = oldPreviewUrl.split('?')[0];
    const absPath = storage.resolveFilePath(cleanUrl);
    if (!absPath || !fs.existsSync(absPath)) return;

    const retiredDir = path.join(storage.getPrivateUploadsDir(), 'backups', 'retired_previews');
    if (!fs.existsSync(retiredDir)) {
      try { fs.mkdirSync(retiredDir, { recursive: true }); } catch (_) {}
    }

    const destFile = `${Date.now()}_${path.basename(absPath)}`;
    const destPath = path.join(retiredDir, destFile);
    await fs.promises.copyFile(absPath, destPath);
    // Unlink old preview file after copy
    try { await fs.promises.unlink(absPath); } catch (_) {}
  } catch (retireErr) {
    console.warn('[Retire Preview Warning]:', retireErr.message);
  }
}

/**
 * GET /admin/tools/regenerate-previews
 * Renders the clean preview regeneration page with dry-run reports.
 */
exports.getRegeneratePreviews = async (req, res, next) => {
  try {
    const Category = require('../../models/Category');
    const previewService = require('../../services/previewService');
    const categories = await Category.getAll();
    const allDesigns = await Design.getAll({ limit: 10000 });
    const designsList = allDesigns.designs || [];

    const totalDesigns = designsList.length;
    let designsWithOriginal = 0;
    let designsNeedingReupload = 0;
    let designsWithPreview = 0;
    let designsPreviewProblems = 0;
    let blouseDesignsCount = 0;

    for (const d of designsList) {
      const prev = previewService.getPrimaryPreview(d);
      if (prev.hasPreview) {
        designsWithPreview++;
        if (!prev.has_thumbnail) {
          designsPreviewProblems++;
        }
      }

      const cleanOrig = await findCleanOriginalForDesign(d);
      if (cleanOrig) {
        designsWithOriginal++;
      } else {
        designsNeedingReupload++;
      }

      const catName = (d.category_name || '').toLowerCase();
      const catSlug = (d.category_slug || '').toLowerCase();
      if (catSlug.includes('blouse') || catName.includes('blouse')) {
        blouseDesignsCount++;
      }
    }

    res.render('admin/tools/regenerate-previews', {
      title: 'Regenerate Previews (Clean — No Watermarks) - ARUVI Admin',
      categories,
      totalDesigns,
      designsWithOriginal,
      designsNeedingReupload,
      designsWithPreview,
      designsPreviewProblems,
      blouseDesignsCount
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /admin/tools/regenerate-previews
 * Batch regenerates clean previews (1200px max, 600px card, 300px thumb) from original uploads.
 * If no original exists, marks design "Needs re-upload" (will NOT re-process watermarked previews).
 */
exports.postRegeneratePreviews = async (req, res, next) => {
  try {
    const previewService = require('../../services/previewService');
    const { 
      dry_run, 
      batch_size = 50, 
      offset = 0, 
      category_id, 
      scope = 'all' 
    } = req.body || {};

    const isDryRun = dry_run === '1' || dry_run === true || dry_run === 'true';
    const limit = parseInt(batch_size, 10) || 50;
    const startOffset = parseInt(offset, 10) || 0;

    // Fetch designs matching category
    const allDesignsResult = await Design.getAll({ 
      category: category_id && category_id !== 'all' ? category_id : null,
      category_slug: category_id && isNaN(category_id) && category_id !== 'all' ? category_id : null,
      limit: 10000 
    });
    let designs = allDesignsResult.designs || [];

    // Filter by scope
    if (scope === 'needs_reupload') {
      designs = designs.filter(d => d.needs_reupload === 1 || d.needs_reupload === true || d.needs_reupload === '1');
    } else if (scope === 'preview_problems') {
      designs = designs.filter(d => {
        const prev = previewService.getPrimaryPreview(d);
        return prev.hasPreview && !prev.has_thumbnail;
      });
    } else if (scope === 'missing_only') {
      designs = designs.filter(d => {
        const prev = previewService.getPrimaryPreview(d);
        return !prev.hasPreview;
      });
    }

    const totalMatching = designs.length;
    const batchDesigns = designs.slice(startOffset, startOffset + limit);

    const items = [];
    let updatedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let needsReuploadCount = 0;

    for (const design of batchDesigns) {
      const itemLog = {
        id: design.id,
        sku: design.sku || 'N/A',
        title: design.title,
        status: 'pending',
        action: '',
        hasOriginal: false,
        previewUrl: design.primary_image || null,
        thumbUrl: null,
        cardUrl: null
      };

      try {
        // Find authentic un-watermarked original file
        const cleanOriginalPath = await findCleanOriginalForDesign(design);

        if (!cleanOriginalPath) {
          // NO clean original exists: DO NOT regenerate from watermarked preview!
          itemLog.hasOriginal = false;
          needsReuploadCount++;

          if (isDryRun) {
            itemLog.status = 'needs_reupload';
            itemLog.action = 'No clean original found. Will be marked "Needs re-upload" (watermarked preview will NOT be re-processed).';
          } else {
            // Live: Mark design as needs_reupload = 1
            if (db.isConnected()) {
              await db.query('UPDATE designs SET needs_reupload = 1 WHERE id = ?', [design.id]);
            }
            // Update fallback store in memory and JSON
            try {
              const fallbackFilePath = path.join(__dirname, '..', '..', 'public', 'uploads', 'fallback_designs.json');
              if (fs.existsSync(fallbackFilePath)) {
                const raw = fs.readFileSync(fallbackFilePath, 'utf8');
                const list = JSON.parse(raw);
                if (Array.isArray(list)) {
                  const m = list.find(d => d.id == design.id);
                  if (m) {
                    m.needs_reupload = 1;
                    fs.writeFileSync(fallbackFilePath, JSON.stringify(list, null, 2), 'utf8');
                  }
                }
              }
            } catch (_) {}

            itemLog.status = 'needs_reupload';
            itemLog.action = 'Marked as "Needs re-upload". Re-upload clean image via Bulk Replace Files by Category.';
          }
          items.push(itemLog);
          continue;
        }

        // Clean original is available
        itemLog.hasOriginal = true;
        const cleanSlug = (design.slug || `design-${design.id}`).replace(/[^a-z0-9_-]/gi, '_');

        if (isDryRun) {
          itemLog.status = 'ready';
          itemLog.action = `Clean original available (${path.basename(cleanOriginalPath)}). Ready to generate clean 1200px, 600px, 300px WebP variants.`;
          itemLog.previewUrl = `/public/uploads/previews/${cleanSlug}_preview.webp`;
          itemLog.thumbUrl = `/public/uploads/previews/thumbs/${cleanSlug}_thumb.webp`;
          updatedCount++;
        } else {
          // Live clean variant generation (pure Sharp resize, NO watermark overlay)
          const oldPrimary = design.primary_image;
          const variants = await previewService.generatePreviewVariants(cleanOriginalPath, `${cleanSlug}_${design.id}`);
          await previewService.setPrimaryPreview(design.id, variants);

          // Retire old watermarked preview file (7-day undo archive)
          if (oldPrimary && !oldPrimary.includes('placeholder-preview')) {
            await retireOldPreviewFile(oldPrimary);
          }

          // Reset needs_reupload in DB
          if (db.isConnected()) {
            await db.query('UPDATE designs SET needs_reupload = 0 WHERE id = ?', [design.id]);
          }

          itemLog.status = 'regenerated';
          itemLog.action = 'Generated clean 1200px, 600px, and 300px WebP variants (no watermark). Old preview retired.';
          itemLog.previewUrl = variants.largeKey;
          itemLog.cardUrl = variants.cardKey;
          itemLog.thumbUrl = variants.thumbKey;
          updatedCount++;
        }
      } catch (procErr) {
        itemLog.status = 'failed';
        itemLog.action = `Error: ${procErr.message}`;
        failedCount++;
      }
      items.push(itemLog);
    }

    if (!isDryRun) {
      ActivityLog.log({
        action: 'REGENERATE_PREVIEWS_CLEAN',
        details: {
          updatedCount,
          skippedCount,
          failedCount,
          needsReuploadCount,
          scope,
          offset: startOffset,
          batchSize: limit,
          totalMatching
        },
        adminId: req.user ? req.user.id : null,
        adminEmail: req.user ? req.user.email : 'admin'
      }).catch(() => {});
    }

    const processedSoFar = startOffset + batchDesigns.length;
    const hasMore = processedSoFar < totalMatching;

    res.json({
      success: true,
      dryRun: isDryRun,
      totalMatching,
      processedSoFar,
      hasMore,
      nextOffset: hasMore ? processedSoFar : null,
      updatedCount,
      skippedCount,
      failedCount,
      needsReuploadCount,
      items
    });
  } catch (err) {
    console.error('postRegeneratePreviews error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * GET /admin/tools/regenerate-previews/export-missing-csv
 * Exports the list of designs WITHOUT an original (they need re-upload via Bulk Replace).
 */
exports.exportMissingPreviewsCsv = async (req, res, next) => {
  try {
    const previewService = require('../../services/previewService');
    const { category_id } = req.query || {};

    const allDesignsResult = await Design.getAll({
      category: category_id && category_id !== 'all' ? category_id : null,
      category_slug: category_id && isNaN(category_id) && category_id !== 'all' ? category_id : null,
      limit: 10000
    });
    const designs = allDesignsResult.designs || [];

    const rows = [
      ['Design ID', 'SKU', 'Title', 'Category', 'Current Preview URL', 'Status', 'Recommended Action']
    ];

    for (const d of designs) {
      const cleanOrig = await findCleanOriginalForDesign(d);
      if (!cleanOrig || d.needs_reupload === 1 || d.needs_reupload === true) {
        const prev = previewService.getPrimaryPreview(d);
        rows.push([
          d.id,
          `"${(d.sku || '').replace(/"/g, '""')}"`,
          `"${(d.title || '').replace(/"/g, '""')}"`,
          `"${(d.category_name || '').replace(/"/g, '""')}"`,
          `"${prev.largeUrl || ''}"`,
          'Needs Re-upload (No original file found on disk)',
          'Re-upload clean design image via Bulk Replace Files by Category'
        ]);
      }
    }

    const csvContent = rows.map(r => r.join(',')).join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=designs_needing_reupload_${Date.now()}.csv`);
    res.send(csvContent);
  } catch (err) {
    console.error('exportMissingPreviewsCsv error:', err);
    next(err);
  }
};

/**
 * GET /admin/tools/regenerate-previews/export-csv
 * Exports the scan/repair audit list as a CSV file
 */
exports.exportRegeneratePreviewsCsv = async (req, res, next) => {
  try {
    const previewService = require('../../services/previewService');
    const { scope = 'all', category_id } = req.query || {};

    const allDesignsResult = await Design.getAll({
      category: category_id && category_id !== 'all' ? category_id : null,
      category_slug: category_id && isNaN(category_id) && category_id !== 'all' ? category_id : null,
      limit: 10000
    });
    let designs = allDesignsResult.designs || [];

    if (scope === 'needs_reupload') {
      designs = designs.filter(d => d.needs_reupload === 1 || d.needs_reupload === true);
    } else if (scope === 'preview_problems') {
      designs = designs.filter(d => {
        const prev = previewService.getPrimaryPreview(d);
        return prev.hasPreview && !prev.has_thumbnail;
      });
    } else if (scope === 'missing_only') {
      designs = designs.filter(d => {
        const prev = previewService.getPrimaryPreview(d);
        return !prev.hasPreview;
      });
    }

    const rows = [
      ['Design ID', 'SKU', 'Title', 'Category', 'Original Available', 'Has Large Preview', 'Has Thumbnail', 'Large Preview URL', 'Needs Re-upload Status']
    ];

    for (const d of designs) {
      const prev = previewService.getPrimaryPreview(d);
      const cleanOrig = await findCleanOriginalForDesign(d);
      rows.push([
        d.id,
        `"${(d.sku || '').replace(/"/g, '""')}"`,
        `"${(d.title || '').replace(/"/g, '""')}"`,
        `"${(d.category_name || '').replace(/"/g, '""')}"`,
        cleanOrig ? 'YES' : 'NO',
        prev.hasPreview ? 'YES' : 'NO',
        prev.has_thumbnail ? 'YES' : 'NO',
        `"${prev.largeUrl}"`,
        cleanOrig ? 'OK (Can Regenerate)' : 'NEEDS_REUPLOAD'
      ]);
    }

    const csvContent = rows.map(r => r.join(',')).join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=preview_audit_${scope}_${Date.now()}.csv`);
    res.send(csvContent);
  } catch (err) {
    console.error('exportRegeneratePreviewsCsv error:', err);
    next(err);
  }
};

exports.matchFileToDesigns = matchFileToDesigns;
exports.findCleanOriginalForDesign = findCleanOriginalForDesign;

/**
 * --------------------------------------------------------------------------
 * Upload Recovery from Old Ephemeral Deployments (hbuilds/versions/*)
 * --------------------------------------------------------------------------
 */
const uploadRecoveryService = require('../../services/uploadRecoveryService');

exports.triggerDeploymentRecovery = async (req, res, next) => {
  try {
    const { dryRun, versionsDir } = req.body || {};
    const isDryRun = dryRun !== false && dryRun !== 'false';
    const job = uploadRecoveryService.startRecoveryJob({
      versionsDir,
      dryRun: isDryRun
    });
    return res.json({
      success: true,
      jobId: job.id,
      dryRun: isDryRun,
      message: `Recovery ${isDryRun ? 'dry-run scan' : 'copy process'} initiated.`
    });
  } catch (err) {
    console.error('[triggerDeploymentRecovery Error]:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.getDeploymentRecoveryStatus = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    const status = uploadRecoveryService.getJobStatus(jobId);
    if (!status) {
      return res.status(404).json({ success: false, message: 'Recovery job not found' });
    }
    return res.json({ success: true, ...status });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.downloadDeploymentRecoveryCsv = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    const csv = uploadRecoveryService.generateCsv(jobId);
    if (!csv) {
      return res.status(404).send('Job report not found');
    }
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="recovery_report_${jobId}.csv"`);
    return res.send(csv);
  } catch (err) {
    next(err);
  }
};

/**
 * --------------------------------------------------------------------------
 * Backups Management: List, Run, Download, Restore
 * --------------------------------------------------------------------------
 */
exports.getBackups = async (req, res, next) => {
  try {
    const storageStatus = storage.getStorageStatus();
    const backups = getBackupsList();
    let health = { healthy: true, totalIssues: 0 };
    try {
      health = await checkSystemHealth();
      health.healthy = health.isHealthy;
    } catch (_) {}

    res.render('admin/tools/backup', {
      title: 'System Backups & Storage - Admin',
      backups: backups || [],
      storageDriver: storageStatus.driver,
      uploadsDir: storageStatus.uploadsDir,
      health,
      page: 'backup'
    });
  } catch (err) {
    next(err);
  }
};

exports.postCreateBackup = async (req, res, next) => {
  try {
    const result = await runBackup();
    await ActivityLog.logFromReq(req, 'create', 'backup', null, `Created full system backup: ${result.filename} (${result.sizeMb} MB)`);
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.json({ success: true, message: `Backup created: ${result.filename} (${result.sizeMb} MB)`, ...result });
    }
    req.flash('success', `Backup successfully created: ${result.filename} (${result.sizeMb} MB)`);
    return res.redirect('/admin/tools/backup');
  } catch (err) {
    console.error('[postCreateBackup Error]:', err);
    if (req.xhr || (req.headers.accept && req.headers.accept.includes('json'))) {
      return res.status(500).json({ success: false, message: err.message });
    }
    req.flash('error', `Backup failed: ${err.message}`);
    return res.redirect('/admin/tools/backup');
  }
};

exports.downloadBackupFile = async (req, res, next) => {
  try {
    const { filename } = req.params;
    const safeFilename = path.basename(filename);
    const backupDir = getBackupDir();
    const filePath = path.join(backupDir, safeFilename);

    if (!fs.existsSync(filePath)) {
      req.flash('error', `Backup archive "${safeFilename}" not found on disk.`);
      return res.redirect('/admin/tools/backup');
    }

    return res.download(filePath, safeFilename);
  } catch (err) {
    next(err);
  }
};

exports.postRestoreBackup = async (req, res, next) => {
  try {
    const { filename } = req.params;
    const result = await restoreFromZip(filename);
    await ActivityLog.logFromReq(req, 'restore', 'backup', null, `Restored database from backup: ${filename}`);
    req.flash('success', `Database successfully restored from ${filename} (${result.executedStatements} statements executed).`);
    return res.redirect('/admin/tools/backup');
  } catch (err) {
    console.error('[postRestoreBackup Error]:', err);
    req.flash('error', `Restore failed: ${err.message}`);
    return res.redirect('/admin/tools/backup');
  }
};

/**
 * Storage Health Upload Test
 */
exports.postTestStorageHealth = async (req, res, next) => {
  try {
    const probeId = Date.now();
    const probePubFilename = `probe_pub_${probeId}.png`;
    const probePrivFilename = `probe_priv_${probeId}.zip`;

    // 1. Test public write
    const pubDest = path.join(storage.getPreviewsDir(), probePubFilename);
    const testPngBuffer = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2d0b0000000049454e44ae426082', 'hex');
    fs.writeFileSync(pubDest, testPngBuffer);
    const publicWriteOk = fs.existsSync(pubDest);

    // 2. Test private write
    const privFolder = path.join(storage.getDesignsDir(), 'probe_test');
    if (!fs.existsSync(privFolder)) fs.mkdirSync(privFolder, { recursive: true });
    const privDest = path.join(privFolder, probePrivFilename);
    fs.writeFileSync(privDest, 'PK_probe_test_zip');
    const privateWriteOk = fs.existsSync(privDest);

    // Clean up
    try { if (fs.existsSync(pubDest)) fs.unlinkSync(pubDest); } catch (_) {}
    try { if (fs.existsSync(privDest)) fs.unlinkSync(privDest); } catch (_) {}
    try { if (fs.existsSync(privFolder)) fs.rmdirSync(privFolder); } catch (_) {}

    return res.json({
      success: true,
      publicWriteOk,
      privateWriteOk,
      uploadsDir: storage.getUploadsDir(),
      isWritable: publicWriteOk && privateWriteOk,
      isUploadBlocked: storage.isUploadBlocked(),
      message: 'Persistent storage write and read test completed successfully.'
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * =========================================================================
 * ORIGINAL FILES CHECK & INTEGRITY AUDIT
 * =========================================================================
 */

exports.getOriginalFilesCheck = async (req, res, next) => {
  try {
    const Category = require('../../models/Category');
    const previewService = require('../../services/previewService');
    const categories = await Category.getAll();
    const allDesignsResult = await Design.getAll({ limit: 10000 });
    const designsList = allDesignsResult.designs || [];

    const totalDesigns = designsList.length;
    let designsWithOriginal = 0;
    let designsNeedingReupload = 0;
    let designsWithPreview = 0;

    const initialResults = [];

    for (let i = 0; i < designsList.length; i++) {
      const d = designsList[i];
      const prev = previewService.getPrimaryPreview(d);
      if (prev.hasPreview) designsWithPreview++;

      const cleanOrig = await findCleanOriginalForDesign(d);
      const isVerified = Boolean(cleanOrig) && !d.needs_reupload;

      if (isVerified) {
        designsWithOriginal++;
      } else {
        designsNeedingReupload++;
      }

      if (i < 50) {
        let origName = d.original_name || null;
        let origSize = d.original_size || 0;
        let checksum = d.checksum || null;

        if (cleanOrig && (!origSize || !checksum)) {
          try {
            const stat = fs.statSync(cleanOrig);
            origSize = origSize || stat.size;
            origName = origName || path.basename(cleanOrig);
            if (!checksum) {
              const buf = fs.readFileSync(cleanOrig);
              checksum = crypto.createHash('sha256').update(buf).digest('hex');
            }
          } catch (_) {}
        }

        initialResults.push({
          id: d.id,
          sku: d.sku,
          title: d.title,
          category_name: d.category_name,
          preview_url: prev.thumbUrl || prev.cardUrl || prev.largeUrl || '/public/images/placeholder.svg',
          has_original: Boolean(cleanOrig),
          original_name: origName,
          original_size: origSize,
          checksum: checksum,
          status: isVerified ? 'verified' : 'needs_reupload'
        });
      }
    }

    res.render('admin/tools/original-files-check', {
      title: 'Original Files Check & Integrity Audit - ARUVI Admin',
      categories,
      totalDesigns,
      designsWithOriginal,
      designsNeedingReupload,
      designsWithPreview,
      initialResults
    });
  } catch (err) {
    next(err);
  }
};

exports.postOriginalFilesScan = async (req, res, next) => {
  try {
    const previewService = require('../../services/previewService');
    const { 
      batch_size = 50, 
      offset = 0, 
      category_id = 'all', 
      dry_run = false 
    } = req.body || {};

    const limit = parseInt(batch_size, 10) || 50;
    const startOffset = parseInt(offset, 10) || 0;
    const isDryRun = dry_run === true || dry_run === 'true' || dry_run === '1';

    const allDesignsResult = await Design.getAll({
      category: category_id && category_id !== 'all' ? category_id : null,
      category_slug: category_id && isNaN(category_id) && category_id !== 'all' ? category_id : null,
      limit: 10000
    });
    const allDesigns = allDesignsResult.designs || [];
    const totalDesigns = allDesigns.length;
    const batch = allDesigns.slice(startOffset, startOffset + limit);

    const results = [];
    let batchVerified = 0;
    let batchNeedingReupload = 0;

    for (const d of batch) {
      const prev = previewService.getPrimaryPreview(d);
      const cleanOrig = await findCleanOriginalForDesign(d);

      let origName = d.original_name || null;
      let origSize = d.original_size || 0;
      let checksum = d.checksum || null;

      if (cleanOrig) {
        try {
          const stat = fs.statSync(cleanOrig);
          origSize = stat.size;
          origName = origName || path.basename(cleanOrig);
          if (!checksum) {
            const buf = fs.readFileSync(cleanOrig);
            checksum = crypto.createHash('sha256').update(buf).digest('hex');
          }

          if (!isDryRun && db.isConnected()) {
            await db.query(
              'UPDATE designs SET needs_reupload = 0, checksum = COALESCE(checksum, ?), original_size = COALESCE(original_size, ?) WHERE id = ?',
              [checksum, origSize, d.id]
            );
          }
        } catch (_) {}

        batchVerified++;
        results.push({
          id: d.id,
          sku: d.sku,
          title: d.title,
          category_name: d.category_name,
          preview_url: prev.thumbUrl || prev.cardUrl || prev.largeUrl || '/public/images/placeholder.svg',
          has_original: true,
          original_name: origName,
          original_size: origSize,
          checksum: checksum,
          status: 'verified'
        });
      } else {
        // No original found - never fabricate originals from previews!
        if (!isDryRun && db.isConnected()) {
          try {
            await db.query('UPDATE designs SET needs_reupload = 1 WHERE id = ?', [d.id]);
          } catch (_) {}
        }

        batchNeedingReupload++;
        results.push({
          id: d.id,
          sku: d.sku,
          title: d.title,
          category_name: d.category_name,
          preview_url: prev.thumbUrl || prev.cardUrl || prev.largeUrl || '/public/images/placeholder.svg',
          has_original: false,
          original_name: null,
          original_size: 0,
          checksum: null,
          status: 'needs_reupload'
        });
      }
    }

    const nextOffset = startOffset + batch.length;
    const isCompleted = nextOffset >= totalDesigns;

    return res.json({
      success: true,
      processed: batch.length,
      offset: nextOffset,
      totalDesigns,
      isCompleted,
      progressPercent: totalDesigns > 0 ? Math.min(100, Math.round((nextOffset / totalDesigns) * 100)) : 100,
      batchVerified,
      batchNeedingReupload,
      results
    });
  } catch (err) {
    console.error('postOriginalFilesScan error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.downloadOriginalFilesCsv = async (req, res, next) => {
  try {
    const { category_id, filter = 'all' } = req.query || {};

    const allDesignsResult = await Design.getAll({
      category: category_id && category_id !== 'all' ? category_id : null,
      category_slug: category_id && isNaN(category_id) && category_id !== 'all' ? category_id : null,
      limit: 10000
    });
    const designs = allDesignsResult.designs || [];

    const rows = [
      ['Design ID', 'SKU', 'Title', 'Category', 'Has Original File', 'Original Filename', 'Original Size Bytes', 'Checksum SHA-256', 'Status']
    ];

    for (const d of designs) {
      const cleanOrig = await findCleanOriginalForDesign(d);
      const isVerified = Boolean(cleanOrig) && !d.needs_reupload;

      if (filter === 'verified' && !isVerified) continue;
      if (filter === 'needs_reupload' && isVerified) continue;

      let origName = d.original_name || '';
      let origSize = d.original_size || 0;
      let checksum = d.checksum || '';

      if (cleanOrig && (!origSize || !checksum)) {
        try {
          const stat = fs.statSync(cleanOrig);
          origSize = origSize || stat.size;
          origName = origName || path.basename(cleanOrig);
          if (!checksum) {
            const buf = fs.readFileSync(cleanOrig);
            checksum = crypto.createHash('sha256').update(buf).digest('hex');
          }
        } catch (_) {}
      }

      const statusText = isVerified ? 'Verified Original' : 'Needs Re-upload';
      const hasOrigText = isVerified ? 'Yes' : 'No';

      rows.push([
        d.id,
        `"${(d.sku || '').replace(/"/g, '""')}"`,
        `"${(d.title || '').replace(/"/g, '""')}"`,
        `"${(d.category_name || '').replace(/"/g, '""')}"`,
        `"${hasOrigText}"`,
        `"${origName.replace(/"/g, '""')}"`,
        origSize,
        `"${checksum}"`,
        `"${statusText}"`
      ]);
    }

    const csvContent = rows.map(r => r.join(',')).join('\n');
    const today = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="aruvi_original_files_check_${today}.csv"`);
    return res.send(csvContent);
  } catch (err) {
    console.error('downloadOriginalFilesCsv error:', err);
    next(err);
  }
};

// ============================================================================
// Category Repair Tool (Dry-Run, Backup, Reassign, Undo, and Missing Categories)
// ============================================================================

exports.getCategoryRepair = async (req, res, next) => {
  try {
    const Category = require('../../models/Category');
    const catsInDb = await db.query('SELECT id, name, slug, is_active FROM categories ORDER BY id ASC');
    const validCatIds = Array.isArray(catsInDb) ? catsInDb.map(c => Number(c.id)) : [];

    // 1. Group designs by category_id
    const designGroups = await db.query(`
      SELECT 
        d.category_id,
        COUNT(*) as count,
        SUM(CASE WHEN d.is_active = 1 THEN 1 ELSE 0 END) as active_count,
        MIN(d.id) as sample_design_id,
        MIN(d.title) as sample_title
      FROM designs d
      GROUP BY d.category_id
    `);

    // Separate into valid vs orphan
    const orphanGroups = [];
    const validGroups = [];

    if (Array.isArray(designGroups)) {
      designGroups.forEach(g => {
        const cid = g.category_id;
        if (!cid || !validCatIds.includes(Number(cid))) {
          let suggestedCat = null;
          if (g.sample_title) {
            const lower = g.sample_title.toLowerCase();
            suggestedCat = catsInDb.find(c => lower.includes(c.name.toLowerCase().split(' ')[0]));
          }
          orphanGroups.push({
            ...g,
            category_id_display: cid === null ? 'NULL (Uncategorized)' : `#${cid}`,
            suggested_category_id: suggestedCat ? suggestedCat.id : (catsInDb[0] ? catsInDb[0].id : null),
            suggested_category_name: suggestedCat ? suggestedCat.name : ''
          });
        } else {
          const cat = catsInDb.find(c => Number(c.id) === Number(cid));
          validGroups.push({
            ...g,
            category_name: cat ? cat.name : `Category #${cid}`
          });
        }
      });
    }

    // 2. Missing categories status
    const historicalNeeded = [
      { name: 'Bulk Designs', slug: 'bulk-designs', description: 'Wholesale & bulk embroidery bundles', icon: 'fa-solid fa-shapes' },
      { name: 'Kids Embroidery', slug: 'kids-embroidery', description: 'Playful & colorful kids embroidery patterns', icon: 'fa-solid fa-shapes' },
      { name: 'Customized Designs', slug: 'customized-designs', description: 'Custom & bespoke embroidery commissions', icon: 'fa-solid fa-wand-magic-sparkles' }
    ];

    const missingCategories = historicalNeeded.map(item => {
      const exists = catsInDb.some(c => c.slug.toLowerCase() === item.slug.toLowerCase() || c.name.toLowerCase() === item.name.toLowerCase());
      return {
        ...item,
        exists
      };
    });

    // 3. Check existing backups in backupsDir within last 7 days
    const backupDir = backupsDir || path.join(projectRoot, 'storage_private', 'backups');
    const backups = [];
    if (fs.existsSync(backupDir)) {
      const files = fs.readdirSync(backupDir).filter(f => f.startsWith('category_repair_backup_') && f.endsWith('.json'));
      const now = Date.now();
      const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
      files.forEach(f => {
        try {
          const filePath = path.join(backupDir, f);
          const stat = fs.statSync(filePath);
          if (now - stat.mtimeMs < SEVEN_DAYS_MS) {
            const raw = fs.readFileSync(filePath, 'utf8');
            const data = JSON.parse(raw);
            backups.push({
              file: f,
              created_at: stat.mtime,
              count: data.affected_count || 0,
              description: data.description || 'Category reassignment backup'
            });
          }
        } catch (_) {}
      });
    }

    res.render('admin/tools/category-repair', {
      title: 'Category Repair - Admin Tools',
      categories: catsInDb || [],
      orphanGroups,
      validGroups,
      missingCategories,
      backups,
      csrfToken: typeof req.csrfToken === 'function' ? req.csrfToken() : (res.locals.csrfToken || '')
    });
  } catch (err) {
    console.error('getCategoryRepair error:', err);
    next(err);
  }
};

exports.postCategoryRepairApply = async (req, res, next) => {
  try {
    const { from_category_id, to_category_id } = req.body;
    if (!to_category_id) {
      req.flash('error', 'Target category is required.');
      return res.redirect('/admin/tools/category-repair');
    }

    const targetCat = await db.query('SELECT id, name FROM categories WHERE id = ?', [to_category_id]);
    if (!targetCat || !targetCat[0]) {
      req.flash('error', 'Target category does not exist.');
      return res.redirect('/admin/tools/category-repair');
    }

    // 1. Fetch designs that will be affected
    let affectedDesigns = [];
    if (from_category_id === 'null' || from_category_id === '' || from_category_id === undefined) {
      affectedDesigns = await db.query('SELECT id, sku, title, category_id FROM designs WHERE category_id IS NULL');
    } else {
      affectedDesigns = await db.query('SELECT id, sku, title, category_id FROM designs WHERE category_id = ?', [from_category_id]);
    }

    if (!affectedDesigns || affectedDesigns.length === 0) {
      req.flash('info', 'No designs matched the selected source category.');
      return res.redirect('/admin/tools/category-repair');
    }

    // 2. Create backup before touching data (SQL & JSON snapshot)
    const backupDir = backupsDir || path.join(projectRoot, 'storage_private', 'backups');
    ensureDir(backupDir);
    const timestamp = Date.now();
    const backupBaseName = `category_repair_backup_${timestamp}`;
    const jsonPath = path.join(backupDir, `${backupBaseName}.json`);
    const sqlPath = path.join(backupDir, `${backupBaseName}.sql`);

    const backupData = {
      timestamp,
      created_at: new Date().toISOString(),
      description: `Reassigned ${affectedDesigns.length} designs to category "${targetCat[0].name}" (#${to_category_id})`,
      from_category_id,
      to_category_id,
      affected_count: affectedDesigns.length,
      designs: affectedDesigns
    };
    fs.writeFileSync(jsonPath, JSON.stringify(backupData, null, 2), 'utf8');

    // Generate restore SQL
    const sqlStatements = affectedDesigns.map(d => {
      const origCid = d.category_id === null ? 'NULL' : d.category_id;
      return `UPDATE designs SET category_id = ${origCid} WHERE id = ${d.id};`;
    });
    fs.writeFileSync(sqlPath, sqlStatements.join('\n'), 'utf8');

    // 3. Execute reassignment
    if (from_category_id === 'null' || from_category_id === '' || from_category_id === undefined) {
      await db.query('UPDATE designs SET category_id = ? WHERE category_id IS NULL', [to_category_id]);
    } else {
      await db.query('UPDATE designs SET category_id = ? WHERE category_id = ?', [to_category_id, from_category_id]);
    }

    const Category = require('../../models/Category');
    Category.invalidateCache();
    await ActivityLog.logFromReq(req, 'repair', 'categories', to_category_id, `Category Repair: Reassigned ${affectedDesigns.length} designs to "${targetCat[0].name}". Backup: ${backupBaseName}.sql`);

    req.flash('success', `Successfully reassigned ${affectedDesigns.length} designs to "${targetCat[0].name}". A 7-day undo snapshot (${backupBaseName}) was created.`);
    res.redirect('/admin/tools/category-repair');
  } catch (err) {
    console.error('postCategoryRepairApply error:', err);
    req.flash('error', `Category repair error: ${err.message}`);
    res.redirect('/admin/tools/category-repair');
  }
};

exports.postCategoryRepairUndo = async (req, res, next) => {
  try {
    const { backupFile } = req.params;
    if (!backupFile || !backupFile.startsWith('category_repair_backup_')) {
      req.flash('error', 'Invalid backup file specified.');
      return res.redirect('/admin/tools/category-repair');
    }

    const backupDir = backupsDir || path.join(projectRoot, 'storage_private', 'backups');
    const jsonPath = path.join(backupDir, backupFile.replace(/\.sql$/, '.json'));
    if (!fs.existsSync(jsonPath)) {
      req.flash('error', 'Backup file not found or expired.');
      return res.redirect('/admin/tools/category-repair');
    }

    const raw = fs.readFileSync(jsonPath, 'utf8');
    const data = JSON.parse(raw);

    if (data.designs && Array.isArray(data.designs)) {
      for (const d of data.designs) {
        await db.query('UPDATE designs SET category_id = ? WHERE id = ?', [d.category_id, d.id]);
      }
    }

    const Category = require('../../models/Category');
    Category.invalidateCache();
    await ActivityLog.logFromReq(req, 'repair_undo', 'categories', null, `Category Repair: Undid ${data.affected_count} designs reassignment from backup ${backupFile}`);

    req.flash('success', `Undo complete! Restored original categories for ${data.affected_count} designs.`);
    res.redirect('/admin/tools/category-repair');
  } catch (err) {
    console.error('postCategoryRepairUndo error:', err);
    req.flash('error', `Undo error: ${err.message}`);
    res.redirect('/admin/tools/category-repair');
  }
};

exports.postCreateMissingCategory = async (req, res, next) => {
  try {
    const { name, slug, description, icon } = req.body;
    if (!name || !name.trim()) {
      req.flash('error', 'Category name is required.');
      return res.redirect('/admin/tools/category-repair');
    }

    const Category = require('../../models/Category');
    const cleanSlug = (slug || name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const isTaken = await Category.isSlugTaken(cleanSlug);
    if (isTaken) {
      req.flash('error', `A category with slug "${cleanSlug}" already exists.`);
      return res.redirect('/admin/tools/category-repair');
    }

    const newId = await Category.create({
      name: name.trim(),
      slug: cleanSlug,
      description: description ? description.trim() : null,
      icon: icon || 'fa-solid fa-shapes',
      sort_order: 20,
      display_order: 20,
      show_on_home: 1,
      is_active: 1
    });

    Category.invalidateCache();
    await ActivityLog.logFromReq(req, 'create', 'category', newId, `Category Repair: Restored missing category "${name.trim()}"`);

    req.flash('success', `Category "${name.trim()}" restored successfully with ID #${newId}.`);
    res.redirect('/admin/tools/category-repair');
  } catch (err) {
    console.error('postCreateMissingCategory error:', err);
    req.flash('error', `Error creating category: ${err.message}`);
    res.redirect('/admin/tools/category-repair');
  }
};

/**
 * GET /admin/tools/missing-format-labels
 * Report listing all designs with 2+ files where any file has an empty or generic ("ZIP"/"RAR") format_label,
 * with inline quick-editing capabilities.
 */
exports.getMissingFormatLabels = async (req, res, next) => {
  try {
    if (!db.isConnected()) {
      req.flash('error', 'Database is not connected.');
      return res.redirect('/admin');
    }

    const multiFileSql = `
      SELECT d.id as design_id, d.title, d.sku, d.slug,
             COUNT(df.id) as total_files,
             SUM(CASE WHEN df.format_label IS NULL OR TRIM(df.format_label) = '' OR UPPER(TRIM(df.format_label)) IN ('ZIP', 'RAR') THEN 1 ELSE 0 END) as missing_count
      FROM designs d
      JOIN design_files df ON df.design_id = d.id AND df.is_preview = 0 AND df.file_kind != 'image'
      GROUP BY d.id
      HAVING total_files >= 2
      ORDER BY missing_count DESC, d.id ASC
    `;

    const allMultiRows = await db.query(multiFileSql);
    const needingRows = allMultiRows.filter(r => parseInt(r.missing_count, 10) > 0);
    const fullyLabeledRows = allMultiRows.filter(r => parseInt(r.missing_count, 10) === 0);

    const designsNeedingLabels = [];
    for (const d of needingRows) {
      const files = await db.query(
        `SELECT id, design_id, file_name, original_name, file_format, label, format_label, format_group, file_size, sort_order
         FROM design_files
         WHERE design_id = ? AND is_preview = 0 AND file_kind != 'image'
         ORDER BY sort_order ASC, id ASC`,
        [d.design_id]
      );
      designsNeedingLabels.push({
        ...d,
        files: files || []
      });
    }

    const completedDesigns = [];
    for (const d of fullyLabeledRows) {
      const files = await db.query(
        `SELECT id, design_id, file_name, original_name, file_format, label, format_label, format_group, file_size, sort_order
         FROM design_files
         WHERE design_id = ? AND is_preview = 0 AND file_kind != 'image'
         ORDER BY sort_order ASC, id ASC`,
        [d.design_id]
      );
      completedDesigns.push({
        ...d,
        files: files || []
      });
    }

    res.render('admin/tools/missing-format-labels', {
      title: 'Missing Format Labels Audit & Quick Editor | Admin',
      designsNeedingLabels,
      completedDesigns,
      totalMultiFileDesigns: allMultiRows.length,
      needingCount: needingRows.length,
      completedCount: fullyLabeledRows.length,
      csrfToken: (req.csrfToken && typeof req.csrfToken === 'function') ? req.csrfToken() : '',
      flash: req.flash ? {
        success: req.flash('success'),
        error: req.flash('error')
      } : { success: [], error: [] }
    });
  } catch (err) {
    console.error('getMissingFormatLabels error:', err);
    next(err);
  }
};

/**
 * POST /admin/tools/missing-format-labels/update
 * Inline AJAX update for format labels and format groups for a design's files.
 */
exports.postUpdateFormatLabelsBatch = async (req, res, next) => {
  try {
    const { designId, updates } = req.body;
    if (!designId || !Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid payload: designId and updates array required.' });
    }

    if (!db.isConnected()) {
      return res.status(500).json({ success: false, message: 'Database is not connected.' });
    }

    // Validate that each label is non-empty and not generic 'ZIP'/'RAR'
    for (let i = 0; i < updates.length; i++) {
      const u = updates[i];
      const lbl = (u.format_label || '').trim();
      if (!lbl || lbl.toUpperCase() === 'ZIP' || lbl.toUpperCase() === 'RAR') {
        return res.status(400).json({
          success: false,
          message: "Please label each file's format, e.g. DST, JEF USHA 450E"
        });
      }
    }

    // Validate uniqueness of labels within the design
    const lowerLabels = updates.map(u => (u.format_label || '').trim().toLowerCase());
    if (new Set(lowerLabels).size !== lowerLabels.length) {
      return res.status(400).json({
        success: false,
        message: "Please label each file's format, e.g. DST, JEF USHA 450E (each label must be unique)"
      });
    }

    // Update each file
    for (const u of updates) {
      const fLabel = (u.format_label || '').trim();
      const fGroup = u.format_group ? u.format_group.trim() : null;
      await db.query(
        'UPDATE design_files SET format_label = ?, label = ?, format_group = ? WHERE id = ? AND design_id = ?',
        [fLabel, fLabel, fGroup, u.fileId, designId]
      );
    }

    // Sync formats string on designs table
    const updatedFormats = await Design.syncDesignFormats(designId);

    return res.json({
      success: true,
      message: 'Format labels saved successfully.',
      formats: updatedFormats
    });
  } catch (err) {
    console.error('postUpdateFormatLabelsBatch error:', err);
    return res.status(500).json({ success: false, message: err.message });
  }
};




