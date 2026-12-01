/**
 * /public/js/admin/design-files.js
 * Robust, idempotent file upload and management engine for Admin Design Edit/Create.
 * Guarded against multiple script executions, duplicate listeners, and double submissions.
 */

(function () {
  'use strict';

  if (window.__designFilesBound) {
    console.warn('[DesignFiles] Script already bound. Skipping duplicate initialization.');
    return;
  }
  window.__designFilesBound = true;

  const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunks
  let isUploadingFiles = false;
  let labelDebounceTimers = {};

  let activeCsrfToken = null;

  // Global helper to refresh and cache a fresh CSRF token from server
  async function refreshCsrfToken() {
    try {
      const res = await fetch('/admin/api/csrf-token?t=' + Date.now(), {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        cache: 'no-store'
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.csrfToken) {
          activeCsrfToken = data.csrfToken;
          const el = document.querySelector('input[name="_csrf"]');
          if (el) el.value = data.csrfToken;
          const meta = document.querySelector('meta[name="csrf-token"]');
          if (meta) meta.setAttribute('content', data.csrfToken);
          window.CSRF_TOKEN = data.csrfToken;
          return data.csrfToken;
        }
      }
    } catch (e) {
      console.warn('[DesignFiles] refreshCsrfToken notice:', e.message);
    }
    return getCsrfToken();
  }

  // Global helper to get CSRF token
  function getCsrfToken() {
    if (activeCsrfToken) return activeCsrfToken;
    const el = document.querySelector('input[name="_csrf"]');
    if (el && el.value) {
      activeCsrfToken = el.value;
      return el.value;
    }
    const meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.content) {
      activeCsrfToken = meta.content;
      return meta.content;
    }
    return window.CSRF_TOKEN || '';
  }

  // Helper to get current design ID
  function getCurrentDesignId() {
    if (window.currentDesignId !== undefined && window.currentDesignId !== null) {
      return String(window.currentDesignId).trim();
    }
    const form = document.getElementById('designForm');
    if (form && form.dataset && form.dataset.designId) {
      return String(form.dataset.designId).trim();
    }
    return '';
  }

  // Initialize staged array if not already defined
  if (!window.stagedDownloadFiles) {
    window.stagedDownloadFiles = [];
  }

  let activeUploadQueue = [];
  let currentFileIdx = 0;
  let pausedChunkState = null;

  /**
   * Uploads a file in 2MB chunks with retry, silent auto-refresh for token mismatches,
   * and clean resume capability.
   */
  async function uploadFileInChunks(file, fileKind = 'machine', onProgress = null, replaceFileId = null, startChunk = 0, existingUploadId = null) {
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    const uploadId = existingUploadId || ('up_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8));
    const designId = getCurrentDesignId();

    // Ensure we start with a fresh token
    let token = await refreshCsrfToken();

    for (let c = startChunk; c < totalChunks; c++) {
      const start = c * CHUNK_SIZE;
      const end = Math.min(file.size, start + CHUNK_SIZE);
      const blob = file.slice(start, end);

      let success = false;
      let lastErr = null;
      let refreshedTokenForChunk = false;

      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const fd = new FormData();
          fd.append('chunk', blob, `chunk_${c}`);
          fd.append('uploadId', uploadId);
          fd.append('chunkIndex', String(c));
          fd.append('totalChunks', String(totalChunks));
          fd.append('_csrf', token);

          // Dual token transmission: header + query string for proxy resilience
          const res = await fetch(`/admin/api/designs/upload-chunk?_csrf=${encodeURIComponent(token)}`, {
            method: 'POST',
            headers: { 'X-CSRF-Token': token },
            body: fd
          });

          // Check if response indicates token mismatch or expired session
          if (res.status === 401 || res.status === 403) {
            let errJson = null;
            try { errJson = await res.json(); } catch (_) {}
            const isCsrf = res.status === 403 || (errJson && (errJson.code === 'EBADCSRF' || (errJson.message && errJson.message.toLowerCase().includes('token'))));
            
            if (isCsrf && !refreshedTokenForChunk) {
              console.warn(`[DesignFiles] Chunk ${c + 1}/${totalChunks} security token mismatch/expired. Silently fetching fresh token and retrying...`);
              refreshedTokenForChunk = true;
              token = await refreshCsrfToken();
              continue; // Silent automatic retry with fresh token!
            }
            lastErr = new Error((errJson && errJson.message) || 'Security token mismatch or expired. Please refresh token and try again.');
            lastErr.isCsrf = true;
            lastErr.status = res.status;
            break;
          }

          const data = await res.json();
          if (res.ok && data.success) {
            success = true;
            break;
          } else {
            const isCsrfMsg = data.code === 'EBADCSRF' || (data.message && data.message.toLowerCase().includes('token'));
            if (isCsrfMsg && !refreshedTokenForChunk) {
              console.warn(`[DesignFiles] Chunk ${c + 1}/${totalChunks} token rejected. Silently refreshing token and retrying...`);
              refreshedTokenForChunk = true;
              token = await refreshCsrfToken();
              continue;
            }
            lastErr = new Error(data.message || 'Chunk error');
          }
        } catch (e) {
          lastErr = e;
        }
      }

      if (!success) {
        const chunkErr = new Error(`Failed uploading chunk ${c + 1} of ${totalChunks}: ${lastErr ? lastErr.message : 'Network error'}`);
        chunkErr.chunkIndex = c;
        chunkErr.uploadId = uploadId;
        chunkErr.totalChunks = totalChunks;
        chunkErr.isCsrf = Boolean(lastErr && lastErr.isCsrf);
        chunkErr.originalError = lastErr;
        throw chunkErr;
      }

      if (onProgress) {
        const pct = Math.round(((c + 1) / totalChunks) * 90);
        onProgress(pct);
      }
    }

    // Complete upload
    const titleEl = document.querySelector('input[name="title"]');
    const skuEl = document.querySelector('input[name="sku"]');
    const completeBody = {
      uploadId,
      totalChunks,
      originalName: file.name,
      fileKind,
      designId: designId || null,
      replaceFileId: replaceFileId || null,
      designTitle: titleEl ? titleEl.value.trim() : (window.DESIGN_TITLE || ''),
      designSku: skuEl ? skuEl.value.trim() : (window.DESIGN_SKU || ''),
      _csrf: token
    };

    let compRes = await fetch(`/admin/api/designs/upload-complete?_csrf=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-CSRF-Token': token
      },
      body: JSON.stringify(completeBody)
    });

    if (compRes.status === 401 || compRes.status === 403) {
      // Auto-refresh token and retry complete once
      token = await refreshCsrfToken();
      completeBody._csrf = token;
      compRes = await fetch(`/admin/api/designs/upload-complete?_csrf=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-CSRF-Token': token
        },
        body: JSON.stringify(completeBody)
      });
    }

    const compData = await compRes.json();
    if (!compRes.ok || !compData.success) {
      throw new Error(compData.message || 'Upload processing failed.');
    }

    if (onProgress) onProgress(100);
    return compData;
  }

  function showUploadError(fileName, err) {
    const pBox = document.getElementById('downloadUploadProgressBox');
    if (pBox) pBox.style.display = 'block';

    const errBox = document.getElementById('downloadUploadErrorBox');
    const errMsg = document.getElementById('downloadUploadErrorMsg');
    const pText = document.getElementById('downloadUploadStatusText');

    if (pText) pText.textContent = `Upload paused on "${fileName}"`;

    if (errBox) {
      if (errMsg) {
        errMsg.textContent = `Failed uploading chunk ${(err.chunkIndex !== undefined ? err.chunkIndex + 1 : 1)} of ${(err.totalChunks || 1)}: ${err.message}. Click "Refresh & Retry" to resume from this chunk.`;
      }
      errBox.style.display = 'block';
    } else {
      alert(`Error uploading "${fileName}": ${err.message}`);
    }
  }

  async function resumeUploadProcess() {
    const errBox = document.getElementById('downloadUploadErrorBox');
    if (errBox) errBox.style.display = 'none';

    const pBox = document.getElementById('downloadUploadProgressBox');
    const pText = document.getElementById('downloadUploadStatusText');
    const pBar = document.getElementById('downloadProgressBarInner');
    const pPct = document.getElementById('downloadUploadPercent');
    if (pBox) pBox.style.display = 'block';

    isUploadingFiles = true;

    // Refresh token right before resuming
    await refreshCsrfToken();

    const designId = getCurrentDesignId();

    try {
      while (currentFileIdx < activeUploadQueue.length) {
        const f = activeUploadQueue[currentFileIdx];
        const startChunk = pausedChunkState ? pausedChunkState.chunkIndex : 0;
        const existingUploadId = pausedChunkState ? pausedChunkState.uploadId : null;
        pausedChunkState = null;

        if (pText) pText.textContent = `Uploading ${f.name} (${currentFileIdx + 1}/${activeUploadQueue.length})...`;

        let result = null;
        try {
          result = await uploadFileInChunks(f, 'machine', (pct) => {
            if (pBar) pBar.style.width = pct + '%';
            if (pPct) pPct.textContent = pct + '%';
          }, null, startChunk, existingUploadId);
        } catch (err) {
          // Pause queue at current chunk and show recovery UI with Refresh & Retry button
          pausedChunkState = {
            chunkIndex: err.chunkIndex !== undefined ? err.chunkIndex : 0,
            uploadId: err.uploadId || null
          };
          showUploadError(f.name, err);
          return; // pause execution until user clicks Refresh & Retry
        }

        if (result && result.file) {
          if (result.file.duplicateWarning) {
            const warnBox = document.getElementById('duplicateChecksumWarning');
            if (warnBox) warnBox.style.display = 'block';
          }
          if (!designId) {
            const isStagedAlready = window.stagedDownloadFiles.some(item => 
              (result.file.id && item.id === result.file.id) ||
              (item.checksum_sha256 && item.checksum_sha256 === result.file.checksum_sha256) ||
              (item.storage_key && item.storage_key === result.file.storage_key)
            );
            if (!isStagedAlready) {
              window.stagedDownloadFiles.push(result.file);
              const stagedIn = document.getElementById('stagedFilesInput');
              if (stagedIn) stagedIn.value = JSON.stringify(window.stagedDownloadFiles);
            }
          } else {
            const stagedIn = document.getElementById('stagedFilesInput');
            if (stagedIn) stagedIn.value = '[]';
          }
          appendDownloadFileRow(result.file);
          const totalRowsNow = document.querySelectorAll('#downloadFilesTableBody .download-file-row').length;
          if (totalRowsNow === 1 && !(result.file.format_label || '').trim() && result.file.detectedFormats && result.file.detectedFormats.length > 0) {
            syncDetectedFormats(result.file.detectedFormats);
          } else {
            refreshFormatsBadges();
          }
        }

        currentFileIdx++;
      }

      // All files complete
      activeUploadQueue = [];
      currentFileIdx = 0;
      pausedChunkState = null;
      if (pText) pText.textContent = 'All files uploaded successfully!';
      if (pBar) pBar.style.width = '100%';
      if (pPct) pPct.textContent = '100%';
      setTimeout(() => { if (pBox) pBox.style.display = 'none'; }, 1200);
    } finally {
      isUploadingFiles = false;
      const fin = document.getElementById('multiDownloadFileInput');
      if (fin) fin.value = '';
    }
  }

  /**
   * Handle file selection for download files.
   */
  async function handleDownloadFilesSelect(files) {
    if (!files || files.length === 0) return;
    if (isUploadingFiles) {
      console.warn('[DesignFiles] An upload is already in progress. Please wait.');
      return;
    }

    const fileList = Array.from(files);
    const existingRows = document.querySelectorAll('#downloadFilesTableBody .download-file-row').length;
    if (existingRows + fileList.length > 20) {
      alert('Maximum 20 download files allowed per design.');
      const fin = document.getElementById('multiDownloadFileInput');
      if (fin) fin.value = '';
      return;
    }

    activeUploadQueue = fileList;
    currentFileIdx = 0;
    pausedChunkState = null;

    const errBox = document.getElementById('downloadUploadErrorBox');
    if (errBox) errBox.style.display = 'none';

    await resumeUploadProcess();
  }

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /**
   * Append a row to the Download Files table, preventing visual duplicate rows.
   */
  function appendDownloadFileRow(fileInfo) {
    const tbody = document.getElementById('downloadFilesTableBody');
    if (!tbody) return;

    const noRow = document.getElementById('noDownloadFilesRow');
    if (noRow) noRow.remove();

    const fileId = fileInfo.id || ('staged_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5));

    // Prevent adding a duplicate DOM row for the same fileId
    if (fileInfo.id && tbody.querySelector(`tr[data-file-id="${fileInfo.id}"]`)) {
      console.warn(`[DesignFiles] Row for file ID ${fileInfo.id} already exists in table. Skipping.`);
      return;
    }

    const fExt = (fileInfo.file_format || (fileInfo.original_name ? fileInfo.original_name.split('.').pop() : 'ZIP')).toUpperCase();
    let badgeClass = 'fmt-badge-zip';
    if (fExt === 'DST') badgeClass = 'fmt-badge-dst';
    else if (fExt === 'PES') badgeClass = 'fmt-badge-pes';
    else if (fExt === 'JEF') badgeClass = 'fmt-badge-jef';
    else if (fExt === 'EXP') badgeClass = 'fmt-badge-exp';
    else if (fExt === 'RAR') badgeClass = 'fmt-badge-rar';
    else if (fExt === 'PNG') badgeClass = 'fmt-badge-png';

    const sizeDisplay = fileInfo.file_size ? (fileInfo.file_size / (1024 * 1024) >= 1 ? (fileInfo.file_size / (1024 * 1024)).toFixed(1) + ' MB' : Math.max(1, Math.round(fileInfo.file_size / 1024)) + ' KB') : '—';
    const dispName = fileInfo.original_name || fileInfo.file_name || ('file_' + fileId);

    const tr = document.createElement('tr');
    tr.className = 'download-file-row';
    tr.dataset.fileId = fileId;
    tr.style.borderBottom = '1px solid #F1E9E0';
    const rawInitLabel = (fileInfo.format_label || fileInfo.label || '').trim();
    const cleanInitLabel = (rawInitLabel && rawInitLabel.toUpperCase() !== 'ZIP' && rawInitLabel.toUpperCase() !== 'RAR' && rawInitLabel !== dispName) ? rawInitLabel : '';
    const initGroup = (fileInfo.format_group || '').trim();

    tr.innerHTML = `
      <td class="df-cell-file" data-label="File" style="font-weight: 600; color: var(--admin-text-dark);">
        <div class="df-file-wrap" title="${escHtml(dispName)}">
          <i class="fa-solid fa-file-zipper" style="color: var(--admin-primary); flex-shrink: 0;"></i>
          <span class="df-file-name" title="${escHtml(dispName)}">${escHtml(dispName)}</span>
        </div>
      </td>
      <td class="df-cell-label" data-label="Format / Type Label">
        <input type="text" class="form-control-custom file-format-label-input" value="${escHtml(cleanInitLabel)}" placeholder="e.g. DST, JEF USHA 450E" data-file-id="${escHtml(fileId)}">
      </td>
      <td class="df-cell-group" data-label="Group (Optional)">
        <input type="text" class="form-control-custom file-format-group-input" value="${escHtml(initGroup)}" placeholder="Auto-detect from label (e.g. JEF)" title="Leave blank to auto-detect from the label (e.g. 'JEF (USHA 550E)' -> group JEF)" data-file-id="${escHtml(fileId)}">
      </td>
      <td class="df-cell-format" data-label="Format">
        <span class="fmt-badge ${badgeClass}" style="padding: 2px 8px; border-radius: 6px; font-size: 0.7rem; font-weight: 800; display: inline-block;">${escHtml(fExt)}</span>
      </td>
      <td class="df-cell-size" data-label="Size" style="font-size: 0.8rem; color: var(--admin-text-muted);">${escHtml(sizeDisplay)}</td>
      <td class="df-cell-actions" data-label="Actions">
        <div class="df-actions-group">
          <button type="button" class="btn btn-sm btn-move-up" title="Move Up" style="background: #F1E9E0; padding: 4px 8px; border-radius: 6px; border: none; cursor: pointer; font-size: 0.72rem;">
            <i class="fa-solid fa-arrow-up"></i>
          </button>
          <button type="button" class="btn btn-sm btn-move-down" title="Move Down" style="background: #F1E9E0; padding: 4px 8px; border-radius: 6px; border: none; cursor: pointer; font-size: 0.72rem;">
            <i class="fa-solid fa-arrow-down"></i>
          </button>
          ${fileInfo.id ? `<a href="/admin/api/designs/files/${fileInfo.id}/download" class="btn btn-sm" title="Download (admin test)" style="background: #E3F2FD; color: #1565C0; padding: 4px 8px; border-radius: 6px; text-decoration: none; font-size: 0.72rem; font-weight: 600;"><i class="fa-solid fa-download"></i></a>` : ''}
          <button type="button" class="btn btn-sm btn-replace-file" data-file-id="${escHtml(fileId)}" title="Replace File" style="background: #FFF3E0; color: #E65100; padding: 4px 8px; border-radius: 6px; border: none; cursor: pointer; font-size: 0.72rem; font-weight: 600;">
            <i class="fa-solid fa-rotate"></i>
          </button>
          <button type="button" class="btn btn-sm btn-delete-file" data-file-id="${escHtml(fileId)}" title="Delete File" style="background: #FFEBEE; color: #C62828; padding: 4px 8px; border-radius: 6px; border: none; cursor: pointer; font-size: 0.72rem; font-weight: 600;">
            <i class="fa-solid fa-trash-can"></i>
          </button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);

    const allRows = document.querySelectorAll('#downloadFilesTableBody .download-file-row');
    const notice = document.getElementById('multipleFilesNotice');
    if (notice) notice.style.display = allRows.length >= 2 ? 'flex' : 'none';
    if (allRows.length >= 2) {
      const lblIn = tr.querySelector('.file-format-label-input');
      if (lblIn && !lblIn.value.trim()) {
        setTimeout(() => { lblIn.focus(); }, 150);
      }
    }
    refreshFormatsBadges();
  }

  function updateFormatsDisplay(formatsStr) {
    const fmtInput = document.getElementById('formatsInput');
    const badgeContainer = document.getElementById('detectedFormatsBadges');
    if (fmtInput) fmtInput.value = formatsStr;
    if (badgeContainer) {
      badgeContainer.innerHTML = '';
      const list = formatsStr.split(',').map(s => s.trim()).filter(Boolean);
      list.forEach(fmt => {
        const span = document.createElement('span');
        span.className = 'detected-fmt-pill';
        span.style.cssText = 'background: #EDE7F6; color: #5E35B1; font-weight: 800; font-size: 0.76rem; padding: 4px 12px; border-radius: 6px; text-transform: uppercase;';
        span.textContent = fmt;
        badgeContainer.appendChild(span);
      });
    }
  }

  function refreshFormatsBadges() {
    const rows = Array.from(document.querySelectorAll('#downloadFilesTableBody .download-file-row'));
    const labels = rows.map(r => {
      const inEl = r.querySelector('.file-format-label-input');
      const val = inEl ? inEl.value.trim() : '';
      if (val && val.toUpperCase() !== 'ZIP' && val.toUpperCase() !== 'RAR') return val;
      return '';
    }).filter(Boolean);
    const distinct = [...new Set(labels)];
    if (distinct.length > 0 || rows.length >= 2) {
      updateFormatsDisplay(distinct.join(', '));
    }
  }

  function syncDetectedFormats(newFmts) {
    const fmtInput = document.getElementById('formatsInput');
    const badgeContainer = document.getElementById('detectedFormatsBadges');
    if (!fmtInput) return;

    let curList = fmtInput.value ? fmtInput.value.split(',').map(s => s.trim().toUpperCase()).filter(Boolean) : [];
    newFmts.forEach(f => {
      const u = f.trim().toUpperCase();
      if (u && !curList.includes(u)) curList.push(u);
    });

    fmtInput.value = curList.join(', ');
    if (badgeContainer) {
      badgeContainer.innerHTML = '';
      curList.forEach(fmt => {
        const span = document.createElement('span');
        span.className = 'detected-fmt-pill';
        span.style.cssText = 'background: #EDE7F6; color: #5E35B1; font-weight: 800; font-size: 0.76rem; padding: 4px 12px; border-radius: 6px; text-transform: uppercase;';
        span.textContent = fmt;
        badgeContainer.appendChild(span);
      });
    }
  }

  async function saveFileFormatData(designId, fileId, format_label, format_group) {
    if (designId && !String(fileId).startsWith('staged_')) {
      const token = getCsrfToken();
      try {
        const res = await fetch(`/admin/api/designs/${designId}/files/update-label/${fileId}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CSRF-Token': token
          },
          body: JSON.stringify({ format_label, format_group, label: format_label, _csrf: token })
        });
        const data = await res.json();
        if (data && data.formats !== undefined) {
          refreshFormatsBadges();
        }
      } catch (err) {
        console.warn('[DesignFiles] Error saving format label:', err);
      }
    } else {
      const item = window.stagedDownloadFiles.find(f => f.id === fileId || f.file_id === fileId);
      if (item) {
        item.format_label = format_label;
        item.label = format_label;
        if (format_group !== null && format_group !== undefined) item.format_group = format_group;
      }
      const stagedIn = document.getElementById('stagedFilesInput');
      if (stagedIn) stagedIn.value = JSON.stringify(window.stagedDownloadFiles);
      refreshFormatsBadges();
    }
  }

  async function saveFileLabel(designId, fileId, label) {
    return saveFileFormatData(designId, fileId, label, null);
  }

  async function deleteDownloadFileRecord(designId, fileId, rowEl) {
    if (!confirm('Are you sure you want to remove this downloadable file?')) return;
    if (designId && !String(fileId).startsWith('staged_')) {
      const token = getCsrfToken();
      const res = await fetch(`/admin/api/designs/${designId}/files/delete/${fileId}`, {
        method: 'POST',
        headers: { 'X-CSRF-Token': token }
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        alert(data.message || 'Error deleting file');
        return;
      }
    } else {
      window.stagedDownloadFiles = window.stagedDownloadFiles.filter(f => f.id !== fileId && f.file_id !== fileId);
      const stagedIn = document.getElementById('stagedFilesInput');
      if (stagedIn) stagedIn.value = JSON.stringify(window.stagedDownloadFiles);
    }

    if (rowEl) rowEl.remove();

    const remaining = document.querySelectorAll('#downloadFilesTableBody .download-file-row');
    const notice = document.getElementById('multipleFilesNotice');
    if (notice) notice.style.display = remaining.length >= 2 ? 'flex' : 'none';

    if (remaining.length === 0) {
      document.getElementById('downloadFilesTableBody').innerHTML = `
        <tr id="noDownloadFilesRow">
          <td colspan="6" style="text-align: center; padding: 2rem 1rem; color: var(--admin-text-muted); font-size: 0.85rem;">
            <i class="fa-solid fa-file-circle-plus" style="font-size: 1.8rem; display: block; margin-bottom: 6px; opacity: 0.5;"></i>
            No download files uploaded yet. Drag &amp; drop machine archives above.
          </td>
        </tr>
      `;
    }
    refreshFormatsBadges();
  }

  function moveFileRowUp(row) {
    if (row && row.previousElementSibling && row.previousElementSibling.classList.contains('download-file-row')) {
      row.parentNode.insertBefore(row, row.previousElementSibling);
      refreshFormatsBadges();
      persistFilesOrder();
    }
  }

  function moveFileRowDown(row) {
    if (row && row.nextElementSibling && row.nextElementSibling.classList.contains('download-file-row')) {
      row.parentNode.insertBefore(row.nextElementSibling, row);
      refreshFormatsBadges();
      persistFilesOrder();
    }
  }

  async function persistFilesOrder() {
    const rows = Array.from(document.querySelectorAll('#downloadFilesTableBody .download-file-row'));
    const order = rows.map(r => r.dataset.fileId).filter(id => id && !id.startsWith('staged_'));
    const designId = getCurrentDesignId();
    if (designId && order.length > 0) {
      const token = getCsrfToken();
      await fetch(`/admin/api/designs/${designId}/files/reorder`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': token
        },
        body: JSON.stringify({ order, _csrf: token })
      });
    }
  }

  function replaceSingleDownloadFile(fileId) {
    const tempInput = document.createElement('input');
    tempInput.type = 'file';
    tempInput.accept = '.zip,.rar,.dst,.pes,.jef,.exp,.png';
    tempInput.onchange = async () => {
      if (tempInput.files && tempInput.files[0]) {
        const file = tempInput.files[0];
        try {
          await uploadFileInChunks(file, 'machine', null, fileId);
          window.location.reload();
        } catch (e) {
          alert('Replace error: ' + e.message);
        }
      }
    };
    tempInput.click();
  }

  /**
   * Bind event delegation and dropzone listeners ONCE on DOM ready.
   */
  function bindHandlers() {
    const table = document.getElementById('downloadFilesTable');
    if (table) {
      // Event delegation for clicks (move up, move down, replace, delete)
      table.addEventListener('click', function (e) {
        const btnUp = e.target.closest('.btn-move-up');
        if (btnUp) {
          e.preventDefault();
          const row = btnUp.closest('tr');
          moveFileRowUp(row);
          return;
        }

        const btnDown = e.target.closest('.btn-move-down');
        if (btnDown) {
          e.preventDefault();
          const row = btnDown.closest('tr');
          moveFileRowDown(row);
          return;
        }

        const btnReplace = e.target.closest('.btn-replace-file');
        if (btnReplace) {
          e.preventDefault();
          const fileId = btnReplace.dataset.fileId || btnReplace.closest('tr')?.dataset.fileId;
          if (fileId) replaceSingleDownloadFile(fileId);
          return;
        }

        const btnDelete = e.target.closest('.btn-delete-file');
        if (btnDelete) {
          e.preventDefault();
          const row = btnDelete.closest('tr');
          const fileId = btnDelete.dataset.fileId || row?.dataset.fileId;
          const designId = getCurrentDesignId();
          if (fileId) deleteDownloadFileRecord(designId, fileId, row);
          return;
        }
      });

      // Helper to extract and persist format data from row
      function persistRowFormat(row) {
        if (!row) return;
        const fileId = row.dataset.fileId;
        const lblIn = row.querySelector('.file-format-label-input');
        const grpIn = row.querySelector('.file-format-group-input');
        const format_label = lblIn ? lblIn.value.trim() : '';
        const format_group = grpIn ? grpIn.value.trim() : '';
        const designId = getCurrentDesignId();
        if (fileId) {
          saveFileFormatData(designId, fileId, format_label, format_group);
        }
      }

      // Event delegation for format label / group change
      table.addEventListener('change', function (e) {
        if (e.target.closest('.file-format-label-input') || e.target.closest('.file-format-group-input') || e.target.closest('.file-label-input')) {
          persistRowFormat(e.target.closest('tr'));
        }
      });

      // Debounced live typing for format label / group inputs
      table.addEventListener('input', function (e) {
        if (e.target.closest('.file-format-label-input') || e.target.closest('.file-format-group-input') || e.target.closest('.file-label-input')) {
          if (e.target.closest('.file-format-label-input')) {
            refreshFormatsBadges();
          }
          const row = e.target.closest('tr');
          const fileId = row ? row.dataset.fileId : null;
          if (fileId) {
            clearTimeout(labelDebounceTimers[fileId]);
            labelDebounceTimers[fileId] = setTimeout(() => {
              persistRowFormat(row);
            }, 350);
          }
        }
      });
    }

    // Client-side form submission validation
    const designForm = document.getElementById('designForm');
    if (designForm) {
      designForm.addEventListener('submit', function (e) {
        const rows = Array.from(document.querySelectorAll('#downloadFilesTableBody .download-file-row'));
        const inlineErrorEl = document.getElementById('formatLabelInlineError');
        if (inlineErrorEl) inlineErrorEl.remove();

        rows.forEach(r => {
          const inp = r.querySelector('.file-format-label-input');
          if (inp) {
            inp.style.border = '';
            inp.style.backgroundColor = '';
          }
        });

        if (rows.length >= 2) {
          const seenLabels = new Set();
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const lblIn = row.querySelector('.file-format-label-input');
            const val = lblIn ? lblIn.value.trim() : '';
            const isGeneric = (val.toUpperCase() === 'ZIP' || val.toUpperCase() === 'RAR');

            if (!val || isGeneric) {
              e.preventDefault();
              e.stopPropagation();
              const errMsg = "Please label each file's format, e.g. DST, JEF USHA 450E";
              
              if (lblIn) {
                lblIn.style.border = '2px solid #D32F2F';
                lblIn.style.backgroundColor = '#FFEBEE';
                lblIn.focus();
                lblIn.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }

              const table = document.getElementById('downloadFilesTable');
              if (table && table.parentNode) {
                const errDiv = document.createElement('div');
                errDiv.id = 'formatLabelInlineError';
                errDiv.style.cssText = 'background: #FFEBEE; border: 1.5px solid #EF5350; color: #C62828; padding: 10px 14px; border-radius: 8px; font-size: 0.84rem; font-weight: 600; margin-bottom: 12px; display: flex; align-items: center; gap: 8px;';
                errDiv.innerHTML = '<i class="fa-solid fa-circle-exclamation"></i> <span>' + errMsg + '</span>';
                table.parentNode.insertBefore(errDiv, table);
              }
              alert(errMsg);
              return false;
            }

            const lower = val.toLowerCase();
            if (seenLabels.has(lower)) {
              e.preventDefault();
              e.stopPropagation();
              const errMsg = "Please label each file's format, e.g. DST, JEF USHA 450E (each label must be unique)";
              
              if (lblIn) {
                lblIn.style.border = '2px solid #D32F2F';
                lblIn.style.backgroundColor = '#FFEBEE';
                lblIn.focus();
                lblIn.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }

              const table = document.getElementById('downloadFilesTable');
              if (table && table.parentNode) {
                const errDiv = document.createElement('div');
                errDiv.id = 'formatLabelInlineError';
                errDiv.style.cssText = 'background: #FFEBEE; border: 1.5px solid #EF5350; color: #C62828; padding: 10px 14px; border-radius: 8px; font-size: 0.84rem; font-weight: 600; margin-bottom: 12px; display: flex; align-items: center; gap: 8px;';
                errDiv.innerHTML = '<i class="fa-solid fa-circle-exclamation"></i> <span>' + errMsg + '</span>';
                table.parentNode.insertBefore(errDiv, table);
              }
              alert(errMsg);
              return false;
            }
            seenLabels.add(lower);
          }
        }

        // Sync latest row labels, groups, and order on Edit Design submit
        const editDesignId = getCurrentDesignId();
        if (editDesignId && rows.length > 0) {
          const stagedIn = document.getElementById('stagedFilesInput');
          if (stagedIn) {
            const payload = rows.map(r => ({
              id: r.dataset.fileId,
              format_label: (r.querySelector('.file-format-label-input')?.value || '').trim(),
              format_group: (r.querySelector('.file-format-group-input')?.value || '').trim()
            }));
            stagedIn.value = JSON.stringify(payload);
          }
        }
        refreshFormatsBadges();
      });
    }

    // Dropzone bindings
    const dlDrop = document.getElementById('downloadFilesDropzone');
    if (dlDrop) {
      ['dragenter', 'dragover'].forEach(evt => {
        dlDrop.addEventListener(evt, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dlDrop.style.borderColor = 'var(--admin-primary)';
          dlDrop.style.background = '#FAF0E8';
        }, false);
      });

      ['dragleave', 'drop'].forEach(evt => {
        dlDrop.addEventListener(evt, (e) => {
          e.preventDefault();
          e.stopPropagation();
          dlDrop.style.borderColor = 'var(--admin-border)';
          dlDrop.style.background = '#FAF6F0';
        }, false);
      });

      dlDrop.addEventListener('drop', (e) => {
        if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          handleDownloadFilesSelect(e.dataTransfer.files);
        }
      }, false);
    }

    // Input file change binding
    const fileInput = document.getElementById('multiDownloadFileInput');
    if (fileInput) {
      // Remove inline onchange if present to avoid duplicate handling
      fileInput.removeAttribute('onchange');
      fileInput.addEventListener('change', function () {
        if (this.files && this.files.length > 0) {
          handleDownloadFilesSelect(this.files);
        }
      });
    }

    // Bind Upload Error Retry & Dismiss buttons
    const retryBtn = document.getElementById('downloadUploadRetryBtn');
    if (retryBtn) {
      retryBtn.addEventListener('click', function () {
        resumeUploadProcess();
      });
    }

    const cancelBtn = document.getElementById('downloadUploadCancelBtn');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', function () {
        const errBox = document.getElementById('downloadUploadErrorBox');
        if (errBox) errBox.style.display = 'none';
        const pBox = document.getElementById('downloadUploadProgressBox');
        if (pBox) pBox.style.display = 'none';
        activeUploadQueue = [];
        currentFileIdx = 0;
        pausedChunkState = null;
        isUploadingFiles = false;
        const fin = document.getElementById('multiDownloadFileInput');
        if (fin) fin.value = '';
      });
    }

    // On edit design page, ensure stagedFilesInput is reset to empty array
    const designId = getCurrentDesignId();
    if (designId) {
      const stagedIn = document.getElementById('stagedFilesInput');
      if (stagedIn) stagedIn.value = '[]';
    }
  }

  // Bind on DOM ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindHandlers);
  } else {
    bindHandlers();
  }

  // Export public methods for backward compatibility
  window.handleDownloadFilesSelect = handleDownloadFilesSelect;
  window.appendDownloadFileRow = appendDownloadFileRow;
  window.saveFileLabel = saveFileLabel;
  window.saveFileFormatData = saveFileFormatData;
  window.deleteDownloadFileRecord = deleteDownloadFileRecord;
  window.moveFileRowUp = moveFileRowUp;
  window.moveFileRowDown = moveFileRowDown;
  window.replaceSingleDownloadFile = replaceSingleDownloadFile;
  window.uploadFileInChunks = uploadFileInChunks;
})();
