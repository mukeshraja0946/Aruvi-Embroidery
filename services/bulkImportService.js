const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const XLSX = require('xlsx');
const AdmZip = require('adm-zip');

const db = require('../config/db');
const storage = require('../config/storage');
const Design = require('../models/Design');
const Category = require('../models/Category');
const Setting = require('../models/Setting');

class BulkImportService {
  /**
   * Generates a clean Excel template with 'Design Products' data sheet + 'Instructions' guide.
   */
  generateTemplateWorkbook() {
    const exampleRows = [
      {
        'Design Name': 'Rose Bridal Blouse Motif',
        'SKU': 'AED-BLO-01',
        'Category': 'Blouse Designs',
        'Original Price MRP': 120,
        'Selling Price': 49,
        'Stitch Front': '',
        'Stitch Back': '',
        'Stitch Sleeve': '',
        'Stitch Total': '',
        'Available Formats': 'DST, PES, JEF, EXP',
        'Description': 'Intricate rose floral embroidery design file for bridal blouses with zari border.',
        'Tags': 'rose, blouse, bridal, zari',
        'Status': 'Active',
        'Preview Image Filename': 'AED-BLO-01.jpg',
        'Extra Image Filenames': 'AED-BLO-01_2.jpg | AED-BLO-01_back.png',
        'Machine ZIP Filename': 'AED-BLO-01.zip',
        'Extra File Filenames': 'AED-BLO-01_2.zip | AED-BLO-01_dst.zip'
      },
      {
        'Design Name': 'Peacock Temple Border',
        'SKU': 'AED-BOR-02',
        'Category': 'Border Designs',
        'Original Price MRP': 150,
        'Selling Price': 59,
        'Stitch Front': '',
        'Stitch Back': '',
        'Stitch Sleeve': '',
        'Stitch Total': '',
        'Available Formats': 'DST, PES, JEF',
        'Description': 'Traditional peacock temple neck border embroidery file for sarees.',
        'Tags': 'peacock, temple, border, saree',
        'Status': 'Active',
        'Preview Image Filename': 'AED-BOR-02.jpg',
        'Extra Image Filenames': '',
        'Machine ZIP Filename': 'AED-BOR-02.zip',
        'Extra File Filenames': ''
      }
    ];

    const instructionRows = [
      { 'Field Name': 'Design Name', 'Required': 'YES', 'Description': 'Name/Title of the embroidery design product.' },
      { 'Field Name': 'SKU', 'Required': 'NO (Auto-assigned if empty)', 'Description': 'Unique Design Code (e.g. AED-BLO-01). Used to match asset filenames.' },
      { 'Field Name': 'Category', 'Required': 'NO', 'Description': 'Name of category (e.g. Blouse Designs, Floral, Borders). Auto-created if new.' },
      { 'Field Name': 'Original Price MRP', 'Required': 'YES', 'Description': 'MRP / List price in INR (number, e.g. 120).' },
      { 'Field Name': 'Selling Price', 'Required': 'YES', 'Description': 'Discounted selling price (number, e.g. 49). Must be <= Original Price.' },
      { 'Field Name': 'Stitch Front', 'Required': 'NO', 'Description': 'Front component stitch count (whole number 0 to 10,000,000).' },
      { 'Field Name': 'Stitch Back', 'Required': 'NO', 'Description': 'Back component stitch count (whole number 0 to 10,000,000).' },
      { 'Field Name': 'Stitch Sleeve', 'Required': 'NO', 'Description': 'Sleeve component stitch count (whole number 0 to 10,000,000).' },
      { 'Field Name': 'Stitch Total', 'Required': 'NO', 'Description': 'Total stitch count. If blank, auto-calculated as front + back + sleeve.' },
      { 'Field Name': 'Available Formats', 'Required': 'NO', 'Description': 'Embroidery formats included (default: DST, PES, JEF, EXP).' },
      { 'Field Name': 'Description', 'Required': 'NO', 'Description': 'Full description displayed on customer product page.' },
      { 'Field Name': 'Tags', 'Required': 'NO', 'Description': 'Comma-separated keywords for search.' },
      { 'Field Name': 'Status', 'Required': 'NO', 'Description': '"Active" or "Draft" (default: Active).' },
      { 'Field Name': 'Preview Image Filename', 'Required': 'RECOMMENDED', 'Description': 'Exact filename of primary preview photo (e.g. AED-01.jpg). Supports spaces.' },
      { 'Field Name': 'Extra Image Filenames', 'Required': 'NO', 'Description': 'Filenames of additional preview images, separated by | or ; (e.g. AED-01_2.png | AED-01_back.jpg).' },
      { 'Field Name': 'Machine ZIP Filename', 'Required': 'RECOMMENDED', 'Description': 'Exact filename of primary machine file or ZIP (e.g. AED-01.zip or DST.zip). Descriptive filenames (beyond bare SKU) automatically set format label & group.' },
      { 'Field Name': 'Extra File Filenames', 'Required': 'NO', 'Description': "In 'Extra Files Filenames', name each file exactly as you want its format option to appear to customers (e.g. 'JEF (USHA 450E).zip'), separated by | for multiple files. The text before the extension becomes the selectable format label; the first word becomes its group automatically." }
    ];

    const wb = XLSX.utils.book_new();
    const wsData = XLSX.utils.json_to_sheet(exampleRows);
    const wsInstructions = XLSX.utils.json_to_sheet(instructionRows);

    XLSX.utils.book_append_sheet(wb, wsData, 'Design Products');
    XLSX.utils.book_append_sheet(wb, wsInstructions, 'Instructions');

    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  /**
   * Helper to normalize keys for flexible alias matching (removes all non-alphanumeric chars)
   */
  normalizeKey(key) {
    return String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  /**
   * Stemming helper for flexible category matching (e.g. "Blouse" = "Blouse Designs")
   */
  stemCategory(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/\b(designs?|collections?)\b/g, '')
      .replace(/[^a-z0-9]/g, '');
  }

  /**
   * Flexible category matcher
   */
  matchCategoryFlexibly(rawCatName, existingCategories) {
    if (!rawCatName || !rawCatName.trim()) return null;
    const raw = rawCatName.trim();
    const lower = raw.toLowerCase();
    const normInput = lower.replace(/[^a-z0-9]/g, '');
    const stemmedInput = this.stemCategory(raw);

    // 1. Exact name or slug match
    for (const c of existingCategories) {
      if (c.name.toLowerCase() === lower || (c.slug && c.slug.toLowerCase() === lower)) {
        return c;
      }
    }

    // 2. Alphanumeric normalized match
    for (const c of existingCategories) {
      const normName = c.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const normSlug = (c.slug || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      if (normName === normInput || normSlug === normInput) {
        return c;
      }
    }

    // 3. Stemmed match stripping 'design(s)', 'collection(s)'
    if (stemmedInput.length >= 3) {
      for (const c of existingCategories) {
        const stemmedCat = this.stemCategory(c.name);
        if (stemmedCat === stemmedInput) return c;
        if (stemmedCat.startsWith(stemmedInput) || stemmedInput.startsWith(stemmedCat)) return c;
      }
    }

    return null;
  }

  /**
   * Idempotently ensure import_job_items has stitch count columns for bulk import
   */
  async ensureJobItemColumns() {
    if (!db.isConnected()) await db.initPool();
    try {
      await db.query(`
        ALTER TABLE \`import_job_items\` 
          ADD COLUMN IF NOT EXISTS \`stitch_count_front\` INT UNSIGNED NULL DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS \`stitch_count_back\` INT UNSIGNED NULL DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS \`stitch_count_sleeve\` INT UNSIGNED NULL DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS \`stitch_count_total\` INT UNSIGNED NULL DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS \`stitch_total_manual\` TINYINT NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS \`extra_image_filenames\` TEXT NULL DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS \`extra_file_filenames\` TEXT NULL DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS \`extra_images_stored\` LONGTEXT NULL DEFAULT NULL,
          ADD COLUMN IF NOT EXISTS \`extra_files_stored\` LONGTEXT NULL DEFAULT NULL
      `).catch(async () => {
        const cols = await db.query(
          "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'import_job_items'"
        ).catch(() => []);
        const existing = new Set(cols.map(c => c.COLUMN_NAME));
        if (!existing.has('stitch_count_front')) await db.query("ALTER TABLE `import_job_items` ADD COLUMN `stitch_count_front` INT UNSIGNED NULL DEFAULT NULL").catch(() => {});
        if (!existing.has('stitch_count_back')) await db.query("ALTER TABLE `import_job_items` ADD COLUMN `stitch_count_back` INT UNSIGNED NULL DEFAULT NULL").catch(() => {});
        if (!existing.has('stitch_count_sleeve')) await db.query("ALTER TABLE `import_job_items` ADD COLUMN `stitch_count_sleeve` INT UNSIGNED NULL DEFAULT NULL").catch(() => {});
        if (!existing.has('stitch_count_total')) await db.query("ALTER TABLE `import_job_items` ADD COLUMN `stitch_count_total` INT UNSIGNED NULL DEFAULT NULL").catch(() => {});
        if (!existing.has('stitch_total_manual')) await db.query("ALTER TABLE `import_job_items` ADD COLUMN `stitch_total_manual` TINYINT NOT NULL DEFAULT 0").catch(() => {});
        if (!existing.has('extra_image_filenames')) await db.query("ALTER TABLE `import_job_items` ADD COLUMN `extra_image_filenames` TEXT NULL DEFAULT NULL").catch(() => {});
        if (!existing.has('extra_file_filenames')) await db.query("ALTER TABLE `import_job_items` ADD COLUMN `extra_file_filenames` TEXT NULL DEFAULT NULL").catch(() => {});
        if (!existing.has('extra_images_stored')) await db.query("ALTER TABLE `import_job_items` ADD COLUMN `extra_images_stored` LONGTEXT NULL DEFAULT NULL").catch(() => {});
        if (!existing.has('extra_files_stored')) await db.query("ALTER TABLE `import_job_items` ADD COLUMN `extra_files_stored` LONGTEXT NULL DEFAULT NULL").catch(() => {});
      });
    } catch (err) {
      // non-fatal
    }
  }

  async hasJobItemStitchColumns() {
    if (!db.isConnected()) return false;
    try {
      const cols = await db.query(
        "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'import_job_items' AND COLUMN_NAME = 'stitch_count_front'"
      );
      return cols && cols.length > 0;
    } catch (e) {
      return false;
    }
  }

  /**
   * Step 1: Safely parse spreadsheet (.xlsx, .csv, .xls) and validate every row.
   * Creates an import_jobs draft record and rows in import_job_items.
   */
  async parseSpreadsheetFile(filePath, originalFilename, userId = null) {
    if (!db.isConnected()) await db.initPool();

    const ext = path.extname(originalFilename || '').toLowerCase();
    if (!['.xlsx', '.xls', '.csv'].includes(ext)) {
      throw new Error('Invalid file format. Please upload an Excel (.xlsx, .xls) or CSV (.csv) spreadsheet.');
    }

    let fileBuffer;
    try {
      fileBuffer = fs.readFileSync(filePath);
    } catch (readErr) {
      throw new Error(`Failed to read uploaded file: ${readErr.message}`);
    }

    let workbook;
    try {
      workbook = XLSX.read(fileBuffer, { type: 'buffer', cellDates: true });
    } catch (parseErr) {
      throw new Error(`Failed to read spreadsheet: ${parseErr.message}. Ensure the file is not corrupted or password-protected.`);
    }

    if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
      throw new Error('The uploaded spreadsheet contains no sheets.');
    }

    // Pick first non-empty sheet
    let targetSheetName = workbook.SheetNames[0];
    let rawRows = [];
    for (const name of workbook.SheetNames) {
      const sheet = workbook.Sheets[name];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', blankrows: false });
      if (rows && rows.length > 0) {
        targetSheetName = name;
        rawRows = rows;
        break;
      }
    }

    if (!rawRows || rawRows.length === 0) {
      throw new Error('Spreadsheet appears to be empty or contains no data rows.');
    }

    // Inspect headers on first row
    const foundHeaders = Object.keys(rawRows[0] || {}).map(h => String(h).trim()).filter(Boolean);

    const findMatchingHeader = (aliases) => {
      for (const alias of aliases) {
        const normAlias = this.normalizeKey(alias);
        for (const h of foundHeaders) {
          if (this.normalizeKey(h) === normAlias) {
            return h;
          }
        }
      }
      return null;
    };

    // 1. Column Alias Definitions
    const titleAliases = ['design name', 'name', 'title', 'design title', 'product name', 'design'];
    const mrpAliases = ['mrp', 'original price', 'mrp / original price', 'mrp/original price', 'original price mrp', 'original price (mrp)', 'regular price', 'mrp price', 'original price inr'];
    const sellingAliases = ['selling price', 'price', 'sale price', 'offer price', 'final price', 'discounted price', 'final selling price'];
    const skuAliases = ['sku', 'design code', 'design code / sku', 'design code/sku', 'code', 'product code', 'design sku'];
    const categoryAliases = ['category', 'category name', 'category slug', 'cat'];
    const formatsAliases = ['available formats', 'formats', 'format', 'file formats', 'file format'];
    const descAliases = ['description', 'details', 'about', 'design description', 'desc'];
    const tagsAliases = ['tags', 'keywords', 'tag'];
    const statusAliases = ['status', 'active', 'is active', 'state'];
    const previewImageAliases = ['preview image filename', 'preview image', 'image filename', 'image', 'preview file', 'image name', 'photo filename'];
    const extraImageAliases = ['extra image filenames', 'extra image filename', 'extra images', 'extra image files', 'additional images', 'additional image filenames', 'extra photos'];
    const machineZipAliases = ['machine zip filename', 'machine file', 'zip filename', 'machine zip', 'zip file', 'embroidery file', 'file filename'];
    const extraFileAliases = ['extra file filenames', 'extra files filenames', 'extra file filename', 'extra files filename', 'extra files', 'extra file', 'additional files', 'additional file filenames', 'extra zip filenames', 'additional zip filenames', 'additional machine files'];

    const stitchFrontAliases = ['stitch front', 'front stitch', 'front stitches', 'stitch_count_front', 'stitch count front', 'front'];
    const stitchBackAliases = ['stitch back', 'back stitch', 'back stitches', 'stitch_count_back', 'stitch count back', 'back'];
    const stitchSleeveAliases = ['stitch sleeve', 'sleeve stitch', 'sleeve stitches', 'stitch_count_sleeve', 'stitch count sleeve', 'sleeve', 'sleeves'];
    const stitchTotalAliases = ['stitch total', 'total stitch', 'total stitches', 'stitch_count_total', 'stitch count total', 'total', 'stitches'];

    // 2. Validate Required Columns: Design Name, MRP, Selling Price
    const hasTitle = Boolean(findMatchingHeader(titleAliases));
    const hasMrp = Boolean(findMatchingHeader(mrpAliases));
    const hasSelling = Boolean(findMatchingHeader(sellingAliases));

    const missingRequired = [];
    if (!hasTitle) missingRequired.push('Design Name');
    if (!hasMrp) missingRequired.push('MRP (Original Price)');
    if (!hasSelling) missingRequired.push('Selling Price');

    if (missingRequired.length > 0) {
      throw new Error(`Missing required column(s): ${missingRequired.join(', ')}. Found columns in your spreadsheet: [${foundHeaders.join(', ')}]. Please ensure your file includes Design Name, MRP, and Selling Price.`);
    }

    // 3. Rating & Review Count Detection (Ignore per requirement 4)
    const hasRating = Boolean(findMatchingHeader(['rating', 'average rating', 'ratings', 'stars']));
    const hasReviewCount = Boolean(findMatchingHeader(['review count', 'reviews count', 'reviews', 'number of reviews']));
    const ratingsIgnored = hasRating || hasReviewCount;

    // Load existing SKUs and Categories from DB
    const existingSkuRows = await db.query('SELECT sku FROM designs WHERE sku IS NOT NULL');
    const existingDbSkus = new Set(existingSkuRows.map(r => this.normalizeKey(r.sku)));
    const existingCategories = await Category.getAll();

    const batchId = crypto.randomBytes(16).toString('hex');
    const seenBatchSkus = new Set();
    const distinctCategoriesMap = new Map();

    let validCount = 0;
    let errorCount = 0;
    let duplicateCount = 0;

    const validatedItems = [];

    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i];
      const rowNum = i + 2; // Row number in spreadsheet (row 1 is header)

      // Value extractor using alias priority
      const getVal = (aliases) => {
        for (const alias of aliases) {
          const normAlias = this.normalizeKey(alias);
          for (const rowKey of Object.keys(row)) {
            if (this.normalizeKey(rowKey) === normAlias) {
              const val = row[rowKey];
              return val !== undefined && val !== null ? String(val).trim() : '';
            }
          }
        }
        return '';
      };

      const title = getVal(titleAliases);
      const sku = getVal(skuAliases);
      const categoryName = getVal(categoryAliases);
      const mrpRaw = getVal(mrpAliases);
      const sellingRaw = getVal(sellingAliases);
      const formats = getVal(formatsAliases) || 'DST, PES, JEF, EXP';
      const description = getVal(descAliases);
      const tags = getVal(tagsAliases);
      const statusRaw = getVal(statusAliases) || 'Active';
      const previewImgRaw = getVal(previewImageAliases);
      const extraImagesRaw = getVal(extraImageAliases);
      const machineZipRaw = getVal(machineZipAliases);
      const extraFilesRaw = getVal(extraFileAliases);

      const rawFront = getVal(stitchFrontAliases);
      const rawBack = getVal(stitchBackAliases);
      const rawSleeve = getVal(stitchSleeveAliases);
      const rawTotal = getVal(stitchTotalAliases);

      // Skip completely blank rows
      if (!title && !sku && !mrpRaw && !sellingRaw && !categoryName && !rawFront && !rawBack && !rawSleeve && !rawTotal && !extraImagesRaw && !extraFilesRaw) {
        continue;
      }

      // Track distinct categories for preview mapping
      if (categoryName) {
        if (!distinctCategoriesMap.has(categoryName)) {
          const matched = this.matchCategoryFlexibly(categoryName, existingCategories);
          distinctCategoriesMap.set(categoryName, {
            spreadsheetCategory: categoryName,
            matchedCategoryId: matched ? matched.id : null,
            matchedCategoryName: matched ? matched.name : null,
            isMatched: Boolean(matched)
          });
        }
      }

      const errors = [];
      let isDuplicate = false;

      // Validation 1: Title
      if (!title) {
        errors.push('Missing required "Design Name".');
      }

      // Validation 2: MRP
      let mrp = parseFloat(mrpRaw);
      if (!mrpRaw || isNaN(mrp) || mrp < 0) {
        errors.push('Invalid "Original Price MRP" (must be a valid number >= 0).');
        mrp = 0;
      }

      // Validation 3: Selling Price
      let sellingPrice = null;
      if (sellingRaw !== '') {
        sellingPrice = parseFloat(sellingRaw);
        if (isNaN(sellingPrice) || sellingPrice < 0) {
          errors.push('"Selling Price" must be a valid number >= 0.');
          sellingPrice = null;
        } else if (sellingPrice > mrp) {
          errors.push(`"Selling Price" (₹${sellingPrice}) cannot exceed Original MRP (₹${mrp}).`);
        }
      } else {
        errors.push('Missing required "Selling Price".');
      }

      // Validation 4: SKU checks
      const normSku = this.normalizeKey(sku);
      if (normSku) {
        if (seenBatchSkus.has(normSku)) {
          errors.push(`Duplicate SKU "${sku}" repeated multiple times within this spreadsheet.`);
          isDuplicate = true;
        } else {
          seenBatchSkus.add(normSku);
        }

        if (existingDbSkus.has(normSku)) {
          isDuplicate = true;
        }
      }

      // Validation 5: Stitch counts
      const parseStitchNumber = (raw, label) => {
        if (!raw) return { val: null, err: null };
        const clean = String(raw).replace(/,/g, '').trim();
        if (clean === '') return { val: null, err: null };
        const n = Number(clean);
        if (isNaN(n) || !Number.isInteger(n) || n < 0 || n > 10000000) {
          return { val: null, err: `Invalid ${label} "${raw}": must be a whole number between 0 and 10,000,000.` };
        }
        return { val: n, err: null };
      };

      const pFront = parseStitchNumber(rawFront, 'Front Stitch');
      const pBack = parseStitchNumber(rawBack, 'Back Stitch');
      const pSleeve = parseStitchNumber(rawSleeve, 'Sleeve Stitch');
      const pTotal = parseStitchNumber(rawTotal, 'Total Stitch');

      if (pFront.err) errors.push(pFront.err);
      if (pBack.err) errors.push(pBack.err);
      if (pSleeve.err) errors.push(pSleeve.err);
      if (pTotal.err) errors.push(pTotal.err);

      let frontVal = pFront.val;
      let backVal = pBack.val;
      let sleeveVal = pSleeve.val;
      let totalVal = pTotal.val;
      let isManualTotal = 0;

      if (totalVal !== null) {
        isManualTotal = 1;
      } else {
        if (frontVal !== null || backVal !== null || sleeveVal !== null) {
          totalVal = (frontVal || 0) + (backVal || 0) + (sleeveVal || 0);
        } else {
          totalVal = null;
        }
      }

      const status = (statusRaw.toLowerCase().includes('draft') || statusRaw === '0' || statusRaw.toLowerCase() === 'inactive') ? 'Draft' : 'Active';

      let validationStatus = 'valid';
      if (errors.length > 0) {
        validationStatus = 'error';
        errorCount++;
      } else if (isDuplicate) {
        validationStatus = 'duplicate';
        duplicateCount++;
      } else {
        validCount++;
      }

      validatedItems.push({
        rowNo: rowNum,
        rowNumber: rowNum,
        sku: sku || null,
        title,
        categoryName: categoryName || 'Uncategorized',
        price: mrp,
        salePrice: sellingPrice,
        formats,
        description,
        tags,
        status,
        imageFilename: previewImgRaw || (sku ? `${sku}.jpg` : null),
        extra_image_filenames: extraImagesRaw || null,
        fileFilename: machineZipRaw || (sku ? `${sku}.zip` : null),
        extra_file_filenames: extraFilesRaw || null,
        stitch_count_front: frontVal,
        stitch_count_back: backVal,
        stitch_count_sleeve: sleeveVal,
        stitch_count_total: totalVal,
        stitch_total_manual: isManualTotal,
        validationStatus,
        validationError: errors.join(' ') || (isDuplicate ? `SKU "${sku}" already exists in store catalog.` : null)
      });
    }

    if (validatedItems.length === 0) {
      throw new Error('No valid rows found in spreadsheet. Please verify file content.');
    }

    // Create job record in database
    const jobRes = await db.query(`
      INSERT INTO \`import_jobs\` 
        (\`batch_id\`, \`status\`, \`total_rows\`, \`valid_rows\`, \`error_rows\`, \`duplicate_rows\`, \`spreadsheet_filename\`, \`created_by\`)
      VALUES (?, 'draft', ?, ?, ?, ?, ?, ?)
    `, [
      batchId,
      validatedItems.length,
      validCount,
      errorCount,
      duplicateCount,
      path.basename(originalFilename),
      userId
    ]);
    const jobId = jobRes.insertId;

    // Ensure columns exist on import_job_items before inserting
    await this.ensureJobItemColumns();
    const hasStitchCols = await this.hasJobItemStitchColumns();

    // Insert items in batches of 200 using mysql2 VALUES ? bulk array placeholder
    const insertBatchSize = 200;
    for (let b = 0; b < validatedItems.length; b += insertBatchSize) {
      const slice = validatedItems.slice(b, b + insertBatchSize);

      if (hasStitchCols) {
        const rows = slice.map(it => [
          jobId,
          it.rowNo,
          it.sku,
          it.title,
          it.categoryName,
          it.price,
          it.salePrice,
          it.formats,
          it.description,
          it.tags,
          it.status,
          it.imageFilename,
          it.fileFilename,
          it.stitch_count_front,
          it.stitch_count_back,
          it.stitch_count_sleeve,
          it.stitch_count_total,
          it.stitch_total_manual,
          it.extra_image_filenames,
          it.extra_file_filenames,
          it.validationStatus,
          it.validationError
        ]);

        await db.query(`
          INSERT INTO \`import_job_items\` 
            (\`job_id\`, \`row_no\`, \`sku\`, \`title\`, \`category_name\`, \`price\`, \`sale_price\`, \`formats\`, \`description\`, \`tags\`, \`status\`, \`image_filename\`, \`file_filename\`, \`stitch_count_front\`, \`stitch_count_back\`, \`stitch_count_sleeve\`, \`stitch_count_total\`, \`stitch_total_manual\`, \`extra_image_filenames\`, \`extra_file_filenames\`, \`validation_status\`, \`validation_error\`)
          VALUES ?
        `, [rows]);
      } else {
        const rows = slice.map(it => [
          jobId,
          it.rowNo,
          it.sku,
          it.title,
          it.categoryName,
          it.price,
          it.salePrice,
          it.formats,
          it.description,
          it.tags,
          it.status,
          it.imageFilename,
          it.fileFilename,
          it.validationStatus,
          it.validationError
        ]);

        await db.query(`
          INSERT INTO \`import_job_items\` 
            (\`job_id\`, \`row_no\`, \`sku\`, \`title\`, \`category_name\`, \`price\`, \`sale_price\`, \`formats\`, \`description\`, \`tags\`, \`status\`, \`image_filename\`, \`file_filename\`, \`validation_status\`, \`validation_error\`)
          VALUES ?
        `, [rows]);
      }
    }

    return {
      batchId,
      jobId,
      sheetName: targetSheetName,
      totalRows: validatedItems.length,
      validRows: validCount,
      errorRows: errorCount,
      duplicateRows: duplicateCount,
      categoriesFound: Array.from(distinctCategoriesMap.values()),
      existingCategories: existingCategories.map(c => ({ id: c.id, name: c.name, slug: c.slug })),
      ratingsIgnored,
      ratingsIgnoredNote: ratingsIgnored ? 'Note: "Rating" and "Review Count" columns were ignored. Customer ratings & reviews are calculated exclusively from verified customer feedback.' : null,
      preview: validatedItems.slice(0, 105).map(it => ({
        rowNo: it.rowNo,
        rowNumber: it.rowNo,
        sku: it.sku,
        title: it.title,
        price: it.price,
        salePrice: it.salePrice,
        categoryName: it.categoryName,
        stitch_count_front: it.stitch_count_front,
        stitch_count_back: it.stitch_count_back,
        stitch_count_sleeve: it.stitch_count_sleeve,
        stitch_count_total: it.stitch_count_total,
        stitch_total_manual: it.stitch_total_manual,
        image_filename: it.imageFilename,
        file_filename: it.fileFilename,
        isDuplicate: it.validationStatus === 'duplicate',
        error: it.validationError
      }))
    };
  }

  /**
   * Extracts a canonical format_label and format_group from an imported machine filename
   * using the Format Keyword Dictionary (stripping design title and SKU tokens first).
   * Returns null for plain SKU-based filenames (e.g. "AED-BLO-362.zip", "AED-BLO-362_2.zip")
   * or unrecognized filenames (no dictionary keyword match), leaving format_label empty/null.
   * Returns { format_label, format_group } when a dictionary keyword matches.
   */
  extractFormatLabelFromImportFilename(filename, sku = '', title = '', dictionary = null) {
    const raw = path.basename(String(filename || '').trim());
    if (!raw) return null;

    const ext = path.extname(raw);
    const stem = (ext ? raw.slice(0, -ext.length) : raw).trim();
    if (!stem) return null;

    if (/^\d+$/.test(stem)) return null;
    if (/^(ZIP|RAR|FILE|DESIGN|ARCHIVE|PACKAGE|UPLOAD)[\s_\-]*\d*$/i.test(stem)) return null;

    const cleanSku = String(sku || '').trim();
    if (cleanSku) {
      const normSku = this.normalizeKey(cleanSku);
      const normStem = this.normalizeKey(stem);
      if (normStem === normSku) return null;

      const escapedTokens = cleanSku.split(/[\s\-_]+/).filter(Boolean).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      if (escapedTokens.length > 0) {
        const skuPattern = new RegExp('^' + escapedTokens.join('[\\s\\-_]*') + '(.*)$', 'i');
        const m = stem.match(skuPattern);
        if (m) {
          const remainder = (m[1] || '').trim();
          if (!remainder || /^[\s_\-\(\)]*(?:file|part|copy|extra|v)?\d+[\)\s]*$/i.test(remainder)) {
            return null;
          }
        }
      }
    }

    if (/^[A-Z]{2,8}(?:[-_][A-Z0-9]{1,8})*[-_]\d+(?:[-_\s]*(?:file|part|copy|extra|v)?\d+)?$/i.test(stem)) {
      return null;
    }

    const detected = Design.detectFormatFromFilename(raw, { title, sku }, dictionary);
    if (detected && detected.format_label) {
      return {
        format_label: detected.format_label,
        format_group: detected.format_group || null
      };
    }

    return null;
  }

  /**
   * Step 2: Upload assets in small batches (5-10 files), matching by exact filename or SKU to import_job_items.
   */
  async processAssetBatch(batchId, files) {
    if (!db.isConnected()) await db.initPool();
    await this.ensureJobItemColumns();

    const [job] = await db.query('SELECT * FROM `import_jobs` WHERE `batch_id` = ?', [batchId]);
    if (!job) {
      throw new Error('Import session not found or expired.');
    }

    const items = await db.query(
      'SELECT `id`, `sku`, `title`, `row_no`, `image_filename`, `file_filename`, `extra_image_filenames`, `extra_file_filenames`, `extra_images_stored`, `extra_files_stored` FROM `import_job_items` WHERE `job_id` = ?',
      [job.id]
    );

    let matchedImages = 0;
    let matchedFiles = 0;
    const uploadedAssetResults = [];

    const allowedImg = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.svg'];
    const allowedMachine = ['.zip', '.dst', '.pes', '.jef', '.exp', '.rar', '.7z'];

    for (const file of files) {
      const rawExt = path.extname(file.originalname || '');
      const ext = rawExt.toLowerCase();
      const uploadOrigName = file.originalname.trim();
      const uploadBase = (rawExt ? uploadOrigName.slice(0, -rawExt.length) : uploadOrigName).trim();
      const normUploadBase = this.normalizeKey(uploadBase);
      const numericId = /^\d+$/.test(uploadBase) ? parseInt(uploadBase, 10) : null;
      const aedMatch = uploadBase.match(/^AED[\s\-_]*0*(\d+)$/i);
      const aedNum = aedMatch ? parseInt(aedMatch[1], 10) : null;

      const isImage = allowedImg.includes(ext);
      const isMachine = allowedMachine.includes(ext);

      if (!isImage && !isMachine) {
        uploadedAssetResults.push({ filename: file.originalname, status: 'unsupported_extension' });
        continue;
      }

      if (isImage) {
        // Save to persistent public preview storage
        const savedUrl = await storage.savePublicFile(file.path, file.originalname, file.mimetype);

        // Robust multi-tier matching for preview image:
        // 1. Exact or case-insensitive image_filename
        // 2. Extra image filenames (split by | or ;)
        // 3. Base filename without extension
        // 4. Normalized key of image_filename
        // 5. SKU match
        // 6. Title match
        let matchedItem = items.find(it => {
          if (it.image_filename) {
            const targetOrig = it.image_filename.trim();
            const targetRawExt = path.extname(targetOrig);
            const targetBase = (targetRawExt ? targetOrig.slice(0, -targetRawExt.length) : targetOrig).trim();
            if (targetOrig.toLowerCase() === uploadOrigName.toLowerCase()) return true;
            if (targetBase.toLowerCase() === uploadBase.toLowerCase()) return true;
            if (this.normalizeKey(targetBase) === normUploadBase) return true;
          }
          if (it.sku && this.normalizeKey(it.sku) === normUploadBase) return true;
          if (it.title && this.normalizeKey(it.title) === normUploadBase) return true;
          if (numericId !== null && it.row_no === numericId) return true;
          if (aedNum !== null && (it.row_no === aedNum || this.normalizeKey(it.sku) === `aed${aedNum}`)) return true;
          return false;
        });

        if (matchedItem) {
          await db.query(
            'UPDATE `import_job_items` SET `image_stored_url` = ?, `image_matched` = 1, `image_filename` = ? WHERE `id` = ?',
            [savedUrl, file.originalname, matchedItem.id]
          );
          matchedItem.image_matched = 1;
          matchedImages++;
          uploadedAssetResults.push({ filename: file.originalname, status: 'matched', type: 'image', sku: matchedItem.sku, rowNo: matchedItem.row_no });
        } else {
          // Check Extra Image Filenames
          let matchedExtraItem = items.find(it => {
            if (!it.extra_image_filenames) return false;
            const extraList = it.extra_image_filenames.split(/[|;]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
            return extraList.includes(uploadOrigName.toLowerCase()) || extraList.includes(uploadBase.toLowerCase());
          });

          if (matchedExtraItem) {
            let storedList = [];
            try {
              if (matchedExtraItem.extra_images_stored) storedList = JSON.parse(matchedExtraItem.extra_images_stored);
            } catch (e) {}
            if (!Array.isArray(storedList)) storedList = [];
            storedList.push({ filename: file.originalname, url: savedUrl, size: file.size });
            matchedExtraItem.extra_images_stored = JSON.stringify(storedList);

            await db.query(
              'UPDATE `import_job_items` SET `extra_images_stored` = ? WHERE `id` = ?',
              [matchedExtraItem.extra_images_stored, matchedExtraItem.id]
            );
            matchedImages++;
            uploadedAssetResults.push({ filename: file.originalname, status: 'matched_extra', type: 'image', sku: matchedExtraItem.sku, rowNo: matchedExtraItem.row_no });
          } else {
            uploadedAssetResults.push({ filename: file.originalname, status: 'unmatched', type: 'image' });
          }
        }
      } else if (isMachine) {
        // Safe inspection against Zip Slip
        if (ext === '.zip') {
          try {
            const testZip = new AdmZip(file.path);
            const entries = testZip.getEntries();
            for (const entry of entries) {
              if (entry.entryName.includes('..') || entry.entryName.startsWith('/')) {
                throw new Error('Potential zip-slip path traversal detected in archive.');
              }
            }
          } catch (zipErr) {
            uploadedAssetResults.push({ filename: file.originalname, status: 'invalid_zip', error: zipErr.message });
            continue;
          }
        }

        // Save to private persistent design storage
        const savedPath = await storage.savePrivateFile(file.path, file.originalname, file.mimetype);

        // Robust multi-tier matching for machine file:
        let matchedItem = items.find(it => {
          if (it.file_filename) {
            const targetOrig = it.file_filename.trim();
            const targetRawExt = path.extname(targetOrig);
            const targetBase = (targetRawExt ? targetOrig.slice(0, -targetRawExt.length) : targetOrig).trim();
            if (targetOrig.toLowerCase() === uploadOrigName.toLowerCase()) return true;
            if (targetBase.toLowerCase() === uploadBase.toLowerCase()) return true;
            if (this.normalizeKey(targetBase) === normUploadBase) return true;
          }
          if (it.sku && this.normalizeKey(it.sku) === normUploadBase) return true;
          if (it.title && this.normalizeKey(it.title) === normUploadBase) return true;
          if (numericId !== null && it.row_no === numericId) return true;
          if (aedNum !== null && (it.row_no === aedNum || this.normalizeKey(it.sku) === `aed${aedNum}`)) return true;
          return false;
        });

        if (matchedItem) {
          const existingDeliberate = this.extractFormatLabelFromImportFilename(matchedItem.file_filename, matchedItem.sku);
          const uploadedDeliberate = this.extractFormatLabelFromImportFilename(file.originalname, matchedItem.sku);
          const storedName = (existingDeliberate && !uploadedDeliberate) ? matchedItem.file_filename : file.originalname;
          await db.query(
            'UPDATE `import_job_items` SET `file_stored_path` = ?, `file_matched` = 1, `file_filename` = ? WHERE `id` = ?',
            [savedPath, storedName, matchedItem.id]
          );
          matchedItem.file_matched = 1;
          matchedItem.file_filename = storedName;
          matchedFiles++;
          uploadedAssetResults.push({ filename: file.originalname, status: 'matched', type: 'machine', sku: matchedItem.sku, rowNo: matchedItem.row_no });
        } else {
          // Check Extra File Filenames
          let matchedSpecEntry = null;
          let matchedSpecIdx = -1;
          let matchedExtraItem = items.find(it => {
            if (!it.extra_file_filenames) return false;
            const rawEntries = it.extra_file_filenames.split(/[|;]+/).map(s => s.trim()).filter(Boolean);
            for (let idx = 0; idx < rawEntries.length; idx++) {
              const entry = rawEntries[idx];
              const entryLower = entry.toLowerCase();
              const entryExt = path.extname(entry);
              const entryBase = (entryExt ? entry.slice(0, -entryExt.length) : entry).trim().toLowerCase();
              if (
                entryLower === uploadOrigName.toLowerCase() ||
                entryLower === uploadBase.toLowerCase() ||
                entryBase === uploadBase.toLowerCase()
              ) {
                matchedSpecEntry = entry;
                matchedSpecIdx = idx;
                return true;
              }
            }
            return false;
          });

          if (matchedExtraItem) {
            let storedList = [];
            try {
              if (matchedExtraItem.extra_files_stored) storedList = JSON.parse(matchedExtraItem.extra_files_stored);
            } catch (e) {}
            if (!Array.isArray(storedList)) storedList = [];
            const entryObj = {
              filename: file.originalname,
              specName: matchedSpecEntry || file.originalname,
              sortOrder: matchedSpecIdx >= 0 ? matchedSpecIdx + 1 : storedList.length + 1,
              path: savedPath,
              size: file.size,
              format: ext.replace('.', '').toUpperCase()
            };
            const existingIdx = storedList.findIndex(x =>
              (x.filename && x.filename.toLowerCase() === file.originalname.toLowerCase()) ||
              (x.specName && entryObj.specName && x.specName.toLowerCase() === entryObj.specName.toLowerCase())
            );
            if (existingIdx >= 0) {
              storedList[existingIdx] = entryObj;
            } else {
              storedList.push(entryObj);
            }
            matchedExtraItem.extra_files_stored = JSON.stringify(storedList);

            await db.query(
              'UPDATE `import_job_items` SET `extra_files_stored` = ? WHERE `id` = ?',
              [matchedExtraItem.extra_files_stored, matchedExtraItem.id]
            );
            matchedFiles++;
            uploadedAssetResults.push({ filename: file.originalname, status: 'matched_extra', type: 'machine', sku: matchedExtraItem.sku, rowNo: matchedExtraItem.row_no });
          } else {
            uploadedAssetResults.push({ filename: file.originalname, status: 'unmatched', type: 'machine' });
          }
        }
      }
    }

    // Return updated match counts for this job
    const [matchCounts] = await db.query(`
      SELECT 
        COUNT(CASE WHEN \`image_matched\` = 1 THEN 1 END) AS total_matched_images,
        COUNT(CASE WHEN \`file_matched\` = 1 THEN 1 END) AS total_matched_files,
        COUNT(*) AS total_items
      FROM \`import_job_items\` 
      WHERE \`job_id\` = ?
    `, [job.id]);

    const totalItems = matchCounts.total_items || 1;
    const totalMatchedImg = matchCounts.total_matched_images || 0;
    const totalMatchedFil = matchCounts.total_matched_files || 0;

    return {
      success: true,
      batchId,
      uploadedCount: files.length,
      matchedImages,
      matchedFiles,
      totalMatchedImages: totalMatchedImg,
      totalMatchedFiles: totalMatchedFil,
      missingImages: Math.max(0, totalItems - totalMatchedImg),
      missingFiles: Math.max(0, totalItems - totalMatchedFil),
      totalItems,
      results: uploadedAssetResults
    };
  }

  /**
   * Step 3: Start background execution of the import.
   */
  async startImportJob(batchId, { updateExisting = false, skipErrors = true, categoryMappings = {} } = {}) {
    if (!db.isConnected()) await db.initPool();

    const [job] = await db.query('SELECT * FROM `import_jobs` WHERE `batch_id` = ?', [batchId]);
    if (!job) throw new Error('Import job not found.');

    if (job.status === 'processing') {
      return { success: true, message: 'Import is already in progress.', jobId: job.id };
    }

    await db.query(
      "UPDATE `import_jobs` SET `status` = 'processing', `update_existing` = ? WHERE `id` = ?",
      [updateExisting ? 1 : 0, job.id]
    );

    // Run in background detached
    setImmediate(() => {
      this.executeImportJob(job.id, { updateExisting, skipErrors, categoryMappings }).catch(err => {
        console.error(`[IMPORT JOB #${job.id} CRITICAL ERROR]:`, err);
      });
    });

    return { success: true, message: 'Import started in background.', jobId: job.id, batchId };
  }

  /**
   * Background Execution Worker for the Import Job
   */
  async executeImportJob(jobId, { updateExisting, skipErrors, categoryMappings = {} }) {
    console.log(`[BULK IMPORT] Executing Import Job #${jobId}...`);

    let importedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    const errorLogs = [];

    try {
      const items = await db.query('SELECT * FROM `import_job_items` WHERE `job_id` = ? ORDER BY `row_no` ASC', [jobId]);
      const keywordDict = await Setting.getFormatKeywordDictionary().catch(() => Setting.getDefaultFormatKeywordDictionary());
      const categories = await Category.getAll();
      const categoryMap = new Map();
      categories.forEach(c => categoryMap.set(this.normalizeKey(c.name), c.id));

      for (const item of items) {
        // Skip invalid rows if skipErrors is checked
        if (item.validation_status === 'error' && skipErrors) {
          skippedCount++;
          await db.query("UPDATE `import_job_items` SET `import_status` = 'skipped', `import_message` = ? WHERE `id` = ?", [item.validation_error, item.id]);
          continue;
        }

        // Handle duplicates
        if (item.validation_status === 'duplicate' && !updateExisting) {
          skippedCount++;
          const reason = 'Skipped: SKU already exists in catalog and "Update existing designs" was not checked.';
          await db.query("UPDATE `import_job_items` SET `import_status` = 'skipped', `import_message` = ? WHERE `id` = ?", [reason, item.id]);
          continue;
        }

        try {
          // 1. Resolve or create Category
          let categoryId = null;
          if (item.category_name) {
            // Check explicit mapping from UI
            if (categoryMappings && categoryMappings[item.category_name] && categoryMappings[item.category_name] !== '__NEW__') {
              categoryId = parseInt(categoryMappings[item.category_name], 10);
            } else {
              // Flexible match against existing categories
              const matched = this.matchCategoryFlexibly(item.category_name, categories);
              if (matched) {
                categoryId = matched.id;
              } else {
                // Check if category already exists in DB by slug or name before inserting
                const newSlug = item.category_name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
                const [existingCat] = await db.query('SELECT `id`, `name` FROM `categories` WHERE `name` = ? OR `slug` = ? LIMIT 1', [item.category_name, newSlug]);
                if (existingCat) {
                  categoryId = existingCat.id;
                } else {
                  categoryId = await Category.create({
                    name: item.category_name,
                    slug: newSlug,
                    display_order: 0
                  });
                  categories.push({ id: categoryId, name: item.category_name, slug: newSlug });
                  categoryMap.set(this.normalizeKey(item.category_name), categoryId);
                }
              }
            }
          }

          // 2. Resolve SKU & Slug
          let finalSku = item.sku;
          if (!finalSku) {
            finalSku = await Design.getNextSkuForCategory(categoryId);
          }

          let existingDesign = null;
          if (db.isConnected()) {
            const [ex] = await db.query('SELECT `id`, `slug` FROM `designs` WHERE `sku` = ? LIMIT 1', [finalSku]);
            existingDesign = ex || null;
          }

          let targetDesignId = null;

          const finalSalePrice = (item.sale_price !== undefined && item.sale_price !== null && item.sale_price !== '') 
            ? item.sale_price 
            : (item.salePrice !== undefined && item.salePrice !== null && item.salePrice !== '' ? item.salePrice : null);

          if (existingDesign && updateExisting) {
            // Update existing product (Never overwrite ratings or reviews)
            targetDesignId = existingDesign.id;
            await Design.update(targetDesignId, {
              title: item.title,
              price: item.price,
              sale_price: finalSalePrice,
              category_id: categoryId,
              formats: item.formats,
              description: item.description,
              tags: item.tags,
              is_active: item.status === 'Active' ? 1 : 0,
              stitch_count_front: item.stitch_count_front !== undefined ? item.stitch_count_front : null,
              stitch_count_back: item.stitch_count_back !== undefined ? item.stitch_count_back : null,
              stitch_count_sleeve: item.stitch_count_sleeve !== undefined ? item.stitch_count_sleeve : null,
              stitch_count_total: item.stitch_count_total !== undefined ? item.stitch_count_total : null,
              stitch_total_manual: item.stitch_total_manual ? 1 : 0,
              import_image_filename: item.image_filename || null,
              import_zip_filename: item.file_filename || null
            });
          } else {
            // Create new design product
            const finalSlug = await Design.generateUniqueSlug(item.title);
            targetDesignId = await Design.create({
              title: item.title,
              sku: finalSku,
              slug: finalSlug,
              price: item.price,
              sale_price: finalSalePrice,
              category_id: categoryId,
              formats: item.formats,
              description: item.description,
              tags: item.tags,
              is_active: item.status === 'Active' ? 1 : 0,
              download_count: 0, // strictly 0
              stitch_count_front: item.stitch_count_front !== undefined ? item.stitch_count_front : null,
              stitch_count_back: item.stitch_count_back !== undefined ? item.stitch_count_back : null,
              stitch_count_sleeve: item.stitch_count_sleeve !== undefined ? item.stitch_count_sleeve : null,
              stitch_count_total: item.stitch_count_total !== undefined ? item.stitch_count_total : null,
              stitch_total_manual: item.stitch_total_manual ? 1 : 0,
              import_image_filename: item.image_filename || null,
              import_zip_filename: item.file_filename || null
            });
          }

          // 3. Attach matched primary image (creates design_images & preview design_files + thumbnail)
          if (item.image_stored_url) {
            await Design.replacePrimaryImage(targetDesignId, item.image_stored_url, item.image_filename, 0);
          }

          // 3b. Attach extra preview gallery images
          if (item.extra_images_stored) {
            try {
              const extraImgs = JSON.parse(item.extra_images_stored);
              if (Array.isArray(extraImgs)) {
                let imgOrder = 1;
                for (const exImg of extraImgs) {
                  if (!exImg.url) continue;
                  await db.query(
                    'INSERT INTO `design_images` (`design_id`, `image_url`, `is_primary`, `display_order`) VALUES (?, ?, 0, ?)',
                    [targetDesignId, exImg.url, imgOrder]
                  );
                  await db.query(
                    `INSERT INTO \`design_files\` 
                      (\`design_id\`, \`file_kind\`, \`label\`, \`original_name\`, \`storage_key\`, \`mime_type\`, \`file_size\`, \`checksum_sha256\`, \`sort_order\`, \`is_primary_preview\`, \`file_name\`, \`file_path\`, \`file_format\`, \`is_preview\`) 
                     VALUES (?, 'image', 'Gallery Preview', ?, ?, 'image/jpeg', ?, NULL, ?, 0, ?, ?, 'JPG', 1)`,
                    [targetDesignId, exImg.filename || 'extra.jpg', exImg.url, exImg.size || 0, imgOrder, exImg.filename || 'extra.jpg', exImg.url]
                  );
                  imgOrder++;
                }
              }
            } catch (exErr) {
              console.warn(`[Bulk Import] extra_images_stored warning for design #${targetDesignId}:`, exErr.message);
            }
          }

          // 4. Attach matched primary machine design file
          const siblingGroups = [];
          let hasDeliberateFormatLabels = false;
          const designCtx = { title: item.title, sku: finalSku };

          if (item.file_stored_path) {
            const primaryName = item.file_filename || `${finalSku}.zip`;
            const fileExt = path.extname(primaryName).replace('.', '').toUpperCase() || 'ZIP';
            const primaryDetected = this.extractFormatLabelFromImportFilename(primaryName, finalSku, item.title, keywordDict);
            const primaryFmtLabel = primaryDetected ? primaryDetected.format_label : null;
            const primaryFmtGroup = primaryDetected
              ? (primaryDetected.format_group || Design.inferFileGroup(primaryFmtLabel, null, siblingGroups, keywordDict, primaryName, designCtx))
              : null;
            if (primaryFmtLabel) hasDeliberateFormatLabels = true;
            if (primaryFmtGroup) siblingGroups.push(primaryFmtGroup);

            await db.query("DELETE FROM `design_files` WHERE `design_id` = ? AND (file_kind != 'image' OR is_preview = 0)", [targetDesignId]);
            await db.query(
              `INSERT INTO \`design_files\` 
                (\`design_id\`, \`file_kind\`, \`label\`, \`format_label\`, \`format_group\`, \`original_name\`, \`storage_key\`, \`mime_type\`, \`file_size\`, \`checksum_sha256\`, \`sort_order\`, \`is_primary_preview\`, \`file_name\`, \`file_path\`, \`file_format\`, \`is_preview\`) 
               VALUES (?, 'machine', ?, ?, ?, ?, ?, 'application/octet-stream', 0, NULL, 0, 0, ?, ?, ?, 0)`,
              [
                targetDesignId,
                primaryFmtLabel || primaryName,
                primaryFmtLabel,
                primaryFmtGroup,
                primaryName,
                item.file_stored_path,
                primaryName,
                item.file_stored_path,
                fileExt
              ]
            );
          }

          // 4b. Attach extra downloadable machine files
          if (item.extra_files_stored) {
            try {
              const extraFils = JSON.parse(item.extra_files_stored);
              if (Array.isArray(extraFils)) {
                const orderedExtras = [...extraFils].sort((a, b) => (a.sortOrder || 999) - (b.sortOrder || 999));
                let sortOrd = 1;
                for (const exFil of orderedExtras) {
                  if (!exFil.path) continue;
                  const fmt = exFil.format || path.extname(exFil.filename || '').replace('.', '').toUpperCase() || 'ZIP';
                  const sourceSpecName = exFil.specName || exFil.filename || '';
                  const exDetected = this.extractFormatLabelFromImportFilename(sourceSpecName, finalSku, item.title, keywordDict);
                  const exFmtLabel = exDetected ? exDetected.format_label : null;
                  const exFmtGroup = exDetected
                    ? (exDetected.format_group || Design.inferFileGroup(exFmtLabel, null, siblingGroups, keywordDict, sourceSpecName, designCtx))
                    : null;
                  if (exFmtLabel) hasDeliberateFormatLabels = true;
                  if (exFmtGroup) siblingGroups.push(exFmtGroup);

                  const existingExtra = await db.query(
                    "SELECT `id` FROM `design_files` WHERE `design_id` = ? AND `storage_key` = ? AND `is_preview` = 0 LIMIT 1",
                    [targetDesignId, exFil.path]
                  );
                  if (existingExtra && existingExtra.length > 0) {
                    await db.query(
                      "UPDATE `design_files` SET `label` = ?, `format_label` = ?, `format_group` = ?, `sort_order` = ? WHERE `id` = ?",
                      [exFmtLabel || exFil.filename || `File ${sortOrd}`, exFmtLabel, exFmtGroup, sortOrd, existingExtra[0].id]
                    );
                  } else {
                    await db.query(
                      `INSERT INTO \`design_files\` 
                        (\`design_id\`, \`file_kind\`, \`label\`, \`format_label\`, \`format_group\`, \`original_name\`, \`storage_key\`, \`mime_type\`, \`file_size\`, \`checksum_sha256\`, \`sort_order\`, \`is_primary_preview\`, \`file_name\`, \`file_path\`, \`file_format\`, \`is_preview\`) 
                       VALUES (?, 'machine', ?, ?, ?, ?, ?, 'application/octet-stream', ?, NULL, ?, 0, ?, ?, ?, 0)`,
                      [
                        targetDesignId,
                        exFmtLabel || exFil.filename || `File ${sortOrd}`,
                        exFmtLabel,
                        exFmtGroup,
                        exFil.filename || 'file',
                        exFil.path,
                        exFil.size || 0,
                        sortOrd,
                        exFil.filename || 'file',
                        exFil.path,
                        fmt
                      ]
                    );
                  }
                  sortOrd++;
                }
              }
            } catch (exErr) {
              console.warn(`[Bulk Import] extra_files_stored warning for design #${targetDesignId}:`, exErr.message);
            }
          }

          if (hasDeliberateFormatLabels) {
            await Design.syncDesignFormats(targetDesignId);
          }

          importedCount++;
          await db.query(
            "UPDATE `import_job_items` SET `import_status` = 'imported', `imported_design_id` = ?, `import_message` = 'Imported successfully' WHERE `id` = ?",
            [targetDesignId, item.id]
          );

        } catch (rowErr) {
          failedCount++;
          errorLogs.push({ rowNo: item.row_no || item.row_number, rowNumber: item.row_no || item.row_number, sku: item.sku, title: item.title, error: rowErr.message });
          await db.query(
            "UPDATE `import_job_items` SET `import_status` = 'failed', `import_message` = ? WHERE `id` = ?",
            [rowErr.message, item.id]
          );
        }

        // Live progress update on import_jobs
        await db.query(
          'UPDATE `import_jobs` SET `imported_count` = ?, `skipped_count` = ?, `failed_count` = ? WHERE `id` = ?',
          [importedCount, skippedCount, failedCount, jobId]
        );
      }

      await db.query(
        "UPDATE `import_jobs` SET `status` = 'completed', `completed_at` = NOW(), `error_log` = ? WHERE `id` = ?",
        [JSON.stringify(errorLogs), jobId]
      );
      console.log(`[BULK IMPORT FINISHED] Job #${jobId}: ${importedCount} imported, ${skippedCount} skipped, ${failedCount} failed.`);

    } catch (jobErr) {
      console.error(`[BULK IMPORT JOB FAILED] Job #${jobId}:`, jobErr);
      await db.query(
        "UPDATE `import_jobs` SET `status` = 'failed', `completed_at` = NOW(), `error_log` = ? WHERE `id` = ?",
        [JSON.stringify([{ error: jobErr.message }]), jobId]
      );
    }
  }

  /**
   * Retrieves live job status and progress.
   */
  async getJobStatus(batchId) {
    if (!db.isConnected()) await db.initPool();

    const [job] = await db.query('SELECT * FROM `import_jobs` WHERE `batch_id` = ?', [batchId]);
    if (!job) return null;

    const total = job.total_rows || 1;
    const progress = Math.min(100, Math.round(((job.imported_count + job.skipped_count + job.failed_count) / total) * 100));

    return {
      batchId: job.batch_id,
      jobId: job.id,
      status: job.status,
      totalRows: job.total_rows,
      validRows: job.valid_rows,
      errorRows: job.error_rows,
      duplicateRows: job.duplicate_rows,
      importedCount: job.imported_count,
      skippedCount: job.skipped_count,
      failedCount: job.failed_count,
      progressPercent: progress,
      completedAt: job.completed_at
    };
  }

  /**
   * Rollback: removes all designs created by a specific import job.
   */
  async rollbackImportJob(batchId) {
    if (!db.isConnected()) await db.initPool();

    const [job] = await db.query('SELECT * FROM `import_jobs` WHERE `batch_id` = ?', [batchId]);
    if (!job) throw new Error('Import job not found.');

    if (job.status === 'rolled_back') {
      return { success: true, message: 'This import has already been rolled back.' };
    }

    const items = await db.query(
      "SELECT `imported_design_id` FROM `import_job_items` WHERE `job_id` = ? AND `import_status` = 'imported' AND `imported_design_id` IS NOT NULL",
      [job.id]
    );

    let removedCount = 0;
    for (const it of items) {
      if (it.imported_design_id) {
        await db.query('DELETE FROM `design_images` WHERE `design_id` = ?', [it.imported_design_id]);
        await db.query('DELETE FROM `design_files` WHERE `design_id` = ?', [it.imported_design_id]);
        await db.query('DELETE FROM `designs` WHERE `id` = ?', [it.imported_design_id]);
        removedCount++;
      }
    }

    await db.query("UPDATE `import_jobs` SET `status` = 'rolled_back' WHERE `id` = ?", [job.id]);
    await db.query("UPDATE `import_job_items` SET `import_status` = 'skipped', `import_message` = 'Rolled back' WHERE `job_id` = ?", [job.id]);

    return {
      success: true,
      message: `Successfully rolled back import job: removed ${removedCount} designs from the catalog.`,
      removedCount
    };
  }

  /**
   * Generates error report CSV for a completed job.
   */
  async generateErrorReportCsv(batchId) {
    if (!db.isConnected()) await db.initPool();

    const [job] = await db.query('SELECT `id`, `batch_id` FROM `import_jobs` WHERE `batch_id` = ?', [batchId]);
    if (!job) throw new Error('Job not found.');

    const failedItems = await db.query(
      "SELECT `row_no`, `sku`, `title`, `import_status`, `validation_error`, `import_message` FROM `import_job_items` WHERE `job_id` = ? AND (`import_status` IN ('skipped', 'failed') OR `validation_status` = 'error')",
      [job.id]
    );

    const headers = ['Row Number', 'SKU', 'Title', 'Import Status', 'Reason / Error'];
    const rows = [headers.join(',')];

    for (const it of failedItems) {
      const row = [
        it.row_no || it.row_number,
        `"${String(it.sku || '').replace(/"/g, '""')}"`,
        `"${String(it.title || '').replace(/"/g, '""')}"`,
        it.import_status,
        `"${String(it.import_message || it.validation_error || 'Error').replace(/"/g, '""')}"`
      ];
      rows.push(row.join(','));
    }

    return rows.join('\r\n');
  }
}

module.exports = new BulkImportService();
