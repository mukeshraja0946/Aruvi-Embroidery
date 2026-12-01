/**
 * Aruvi Embroidery — Manage Designs Per-Column Inline Edit Engine
 * Handles: Preview Quick-Replace, Inline Name (with optional slug), Inline SKU,
 * Searchable Category Popover, Download Files & Format Labels Popover (chunked upload),
 * Inline Price + % OFF recalculation, and Auto/Manual Stitch Count Popover.
 */
(function (window, document) {
  'use strict';

  const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunk size matching form editor

  function getCsrf() {
    if (window.CSRF_TOKEN) return window.CSRF_TOKEN;
    const meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.getAttribute('content')) return meta.getAttribute('content');
    return '';
  }

  async function refreshCsrfToken() {
    try {
      const res = await fetch('/admin/api/csrf-token', { headers: { 'Accept': 'application/json' } });
      if (res.ok) {
        const data = await res.json();
        if (data && data.csrfToken) {
          window.CSRF_TOKEN = data.csrfToken;
          const meta = document.querySelector('meta[name="csrf-token"]');
          if (meta) meta.setAttribute('content', data.csrfToken);
          return data.csrfToken;
        }
      }
    } catch (_) {}
    return getCsrf();
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, m => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[m]));
  }

  function showToast(msg, isError = false) {
    let toast = document.getElementById('adminInlineToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'adminInlineToast';
      toast.style.cssText = 'position: fixed; top: 22px; right: 22px; padding: 0.85rem 1.35rem; border-radius: 12px; box-shadow: 0 10px 28px rgba(0,0,0,0.22); z-index: 1000000; display: none; align-items: center; gap: 10px; font-weight: 600; font-size: 0.92rem; max-width: 380px;';
      document.body.appendChild(toast);
    }
    toast.style.background = isError ? '#991B1B' : '#1B5E20';
    toast.style.color = '#FFFFFF';
    toast.style.border = isError ? '2px solid #FCA5A5' : '2px solid #81C784';
    toast.innerHTML = `<i class="fa-solid ${isError ? 'fa-circle-exclamation' : 'fa-circle-check'}" style="font-size: 1.15rem;"></i><span>${escapeHtml(msg)}</span>`;
    toast.style.display = 'flex';
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => { toast.style.display = 'none'; }, isError ? 4500 : 2800);
  }

  async function postJson(url, payload) {
    const csrf = getCsrf();
    const body = Object.assign({ _csrf: csrf }, payload || {});
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        'X-CSRF-Token': csrf
      },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({ success: false, message: 'Server returned invalid response.' }));
    if (!res.ok && data.success === undefined) {
      data.success = false;
    }
    return data;
  }

  function getCategoryBadgeClass(catName) {
    const n = String(catName || '');
    if (n.includes('Animal')) return 'cat-tag-animals';
    if (n.includes('Blouse')) return 'cat-tag-blouse';
    if (n.includes('Monogram')) return 'cat-tag-monogram';
    return 'cat-tag-floral';
  }

  // ---------------------------------------------------------------------------
  // Popover Positioning & Outside Click / Escape Dismissal
  // ---------------------------------------------------------------------------
  let activePopover = null;
  let activeTrigger = null;

  function closeActivePopover() {
    if (activePopover) {
      if (activePopover._mo) {
        try { activePopover._mo.disconnect(); } catch (_) {}
      }
      if (activePopover.parentNode) {
        activePopover.parentNode.removeChild(activePopover);
      }
    }
    activePopover = null;
    activeTrigger = null;
  }

  function clampPopoverPosition(pop, anchorEl, widthPx) {
    if (!pop) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = anchorEl ? anchorEl.getBoundingClientRect() : {
      left: vw / 2 - widthPx / 2,
      bottom: vh / 3,
      top: vh / 3
    };
    const popRect = pop.getBoundingClientRect();
    const actualW = Math.min(widthPx, popRect.width || widthPx);
    const actualH = popRect.height || 0;

    const left = Math.min(Math.max(12, rect.left), Math.max(12, vw - actualW - 12));
    let top = rect.bottom + 6;
    if (top + actualH > vh - 12) {
      const aboveTop = rect.top - actualH - 6;
      top = aboveTop >= 12 ? aboveTop : Math.max(12, vh - actualH - 12);
    }
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function createAnchoredPopover(anchorEl, widthPx) {
    closeActivePopover();
    const pop = document.createElement('div');
    pop.className = 'admin-inline-popover';
    pop.style.cssText = `position: fixed; z-index: 999995; width: ${widthPx}px; max-width: calc(100vw - 24px); max-height: calc(100vh - 24px); overflow-y: auto; background: #FFFFFF; border: 1px solid #E2D7CB; border-radius: 14px; box-shadow: 0 14px 36px rgba(35,24,21,0.18); padding: 14px; box-sizing: border-box;`;
    document.body.appendChild(pop);

    clampPopoverPosition(pop, anchorEl, widthPx);
    if (typeof MutationObserver === 'function') {
      const mo = new MutationObserver(() => clampPopoverPosition(pop, anchorEl, widthPx));
      mo.observe(pop, { childList: true, subtree: true });
      pop._mo = mo;
    }

    activePopover = pop;
    activeTrigger = anchorEl;
    pop._openedAt = Date.now();
    return pop;
  }

  document.addEventListener('click', (e) => {
    if (!activePopover) return;
    if (Date.now() - (activePopover._openedAt || 0) < 60) return;
    if (activePopover.contains(e.target)) return;
    if (activeTrigger && activeTrigger.contains(e.target)) return;
    closeActivePopover();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activePopover) {
      closeActivePopover();
    }
  });

  // ---------------------------------------------------------------------------
  // 1. DESIGN PREVIEW QUICK-REPLACE POPOVER
  // ---------------------------------------------------------------------------
  function openPreviewPopover(id, triggerEl) {
    const row = document.getElementById('designRow-' + id);
    const titleEl = document.getElementById('nameText-' + id);
    const designTitle = (titleEl && titleEl.textContent.trim()) || (triggerEl && triggerEl.dataset.title) || ('#' + id);
    const imgEl = document.getElementById('designImg-' + id);
    const curSrc = (imgEl && imgEl.getAttribute('src')) || (triggerEl && triggerEl.dataset.src) || '/public/images/placeholder-preview.svg';

    const pop = createAnchoredPopover(triggerEl, 320);
    pop.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
        <strong style="font-size: 0.86rem; color: var(--admin-text-dark);">Replace Preview Image</strong>
        <button type="button" data-close-pop="1" style="background: none; border: none; font-size: 1.15rem; color: var(--admin-text-muted); cursor: pointer;">&times;</button>
      </div>
      <div style="font-size: 0.74rem; color: var(--admin-text-muted); margin-bottom: 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(designTitle)} (#${id})</div>
      <div data-dropzone="1" style="border: 2px dashed var(--admin-border, #D5C7B8); border-radius: 10px; padding: 12px; text-align: center; background: #FAF6F0; cursor: pointer; margin-bottom: 10px;">
        <img data-preview="1" src="${escapeHtml(curSrc)}" alt="Preview" style="width: 74px; height: 74px; object-fit: contain; border-radius: 8px; background: #FFF; border: 1px solid var(--admin-border); margin: 0 auto 6px;">
        <div data-file-hint="1" style="font-size: 0.75rem; color: var(--admin-text-muted);">Drag &amp; drop image or click to choose<br><span style="font-size: 0.68rem;">(PNG, JPG, WEBP)</span></div>
        <input type="file" data-file-input="1" accept=".png,.jpg,.jpeg,.webp,.avif" style="display: none;">
      </div>
      <div data-err="1" style="display: none; font-size: 0.74rem; color: #C62828; font-weight: 600; margin-bottom: 8px;"></div>
      <div style="display: flex; gap: 8px; justify-content: flex-end;">
        <button type="button" data-close-pop="1" style="height: 32px; padding: 0 12px; border-radius: 7px; border: 1px solid var(--admin-border); background: #FFF; font-size: 0.78rem; font-weight: 600; cursor: pointer;">Cancel</button>
        <button type="button" data-save="1" disabled style="height: 32px; padding: 0 14px; border-radius: 7px; border: none; background: var(--admin-primary, #B8402A); color: #FFF; font-size: 0.78rem; font-weight: 600; cursor: pointer; opacity: 0.5;">Save Image</button>
      </div>
    `;

    const fileInput = pop.querySelector('[data-file-input="1"]');
    const dz = pop.querySelector('[data-dropzone="1"]');
    const prevImg = pop.querySelector('[data-preview="1"]');
    const hint = pop.querySelector('[data-file-hint="1"]');
    const saveBtn = pop.querySelector('[data-save="1"]');
    const errEl = pop.querySelector('[data-err="1"]');
    let chosenFile = null;

    pop.querySelectorAll('[data-close-pop="1"]').forEach(b => b.addEventListener('click', closeActivePopover));

    function setChosen(f) {
      if (!f) return;
      if (!/\.(png|jpe?g|webp|avif)$/i.test(f.name)) {
        errEl.textContent = 'Unsupported format. Please select PNG, JPG, or WEBP.';
        errEl.style.display = 'block';
        return;
      }
      errEl.style.display = 'none';
      chosenFile = f;
      saveBtn.disabled = false;
      saveBtn.style.opacity = '1';
      hint.innerHTML = `<strong style="color: var(--admin-text-dark);">${escapeHtml(f.name)}</strong>`;
      const reader = new FileReader();
      reader.onload = (e) => { prevImg.src = e.target.result; };
      reader.readAsDataURL(f);
    }

    dz.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => { if (fileInput.files[0]) setChosen(fileInput.files[0]); });
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.style.borderColor = 'var(--admin-primary, #B8402A)'; });
    dz.addEventListener('dragleave', () => { dz.style.borderColor = 'var(--admin-border, #D5C7B8)'; });
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.style.borderColor = 'var(--admin-border, #D5C7B8)';
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
        setChosen(e.dataTransfer.files[0]);
      }
    });

    saveBtn.addEventListener('click', async () => {
      if (!chosenFile) return;
      const origHtml = saveBtn.innerHTML;
      saveBtn.disabled = true;
      saveBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
      errEl.style.display = 'none';

      const prevSrc = imgEl ? imgEl.getAttribute('src') : null;
      const fd = new FormData();
      fd.append('_csrf', getCsrf());
      fd.append('image', chosenFile);

      try {
        const res = await fetch(`/admin/designs/replace-image/${id}`, {
          method: 'POST',
          headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'X-CSRF-Token': getCsrf() },
          body: fd
        });
        const data = await res.json();
        if (data && data.success) {
          const nextUrl = (data.thumbUrl || data.imageUrl || prevSrc) + '?v=' + Date.now();
          if (imgEl) {
            imgEl.src = nextUrl;
            imgEl.style.display = 'block';
            imgEl.style.opacity = '1';
            imgEl.style.border = '1px solid var(--admin-border)';
          }
          const noPrev = document.getElementById('noPreviewBadge-' + id);
          if (noPrev) noPrev.remove();
          const missThumb = document.getElementById('missingThumbBadge-' + id);
          if (missThumb) missThumb.remove();
          if (row) {
            const pBtn = row.querySelector('.inline-preview-pencil');
            if (pBtn) pBtn.dataset.src = nextUrl;
          }
          closeActivePopover();
          showToast('Saved preview image');
        } else {
          errEl.textContent = (data && data.message) || 'Failed to replace preview image.';
          errEl.style.display = 'block';
          saveBtn.disabled = false;
          saveBtn.innerHTML = origHtml;
        }
      } catch (err) {
        if (imgEl && prevSrc) imgEl.src = prevSrc;
        errEl.textContent = err.message || 'Network error while uploading image.';
        errEl.style.display = 'block';
        saveBtn.disabled = false;
        saveBtn.innerHTML = origHtml;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 2. DESIGN NAME INLINE EDIT
  // ---------------------------------------------------------------------------
  function startNameEdit(id) {
    closeActivePopover();
    const cell = document.getElementById('nameCell-' + id);
    const disp = document.getElementById('nameDisplay-' + id);
    const box = document.getElementById('nameEditBox-' + id);
    const input = document.getElementById('nameInput-' + id);
    const err = document.getElementById('nameError-' + id);
    const slugChk = document.getElementById('nameSlugCheck-' + id);
    if (!cell || !disp || !box || !input) return;

    input.value = cell.dataset.title || '';
    if (slugChk) slugChk.checked = false;
    if (err) { err.style.display = 'none'; err.textContent = ''; }
    disp.style.display = 'none';
    box.style.display = 'flex';
    input.focus();
    input.select();
  }

  function cancelNameEdit(id) {
    const cell = document.getElementById('nameCell-' + id);
    const disp = document.getElementById('nameDisplay-' + id);
    const box = document.getElementById('nameEditBox-' + id);
    const input = document.getElementById('nameInput-' + id);
    const err = document.getElementById('nameError-' + id);
    if (input && cell) input.value = cell.dataset.title || '';
    if (err) { err.style.display = 'none'; err.textContent = ''; }
    if (box) box.style.display = 'none';
    if (disp) disp.style.display = 'inline-flex';
  }

  function handleNameKey(event, id) {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveNameEdit(id);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelNameEdit(id);
    }
  }

  async function saveNameEdit(id) {
    const cell = document.getElementById('nameCell-' + id);
    const textEl = document.getElementById('nameText-' + id);
    const input = document.getElementById('nameInput-' + id);
    const slugChk = document.getElementById('nameSlugCheck-' + id);
    const errEl = document.getElementById('nameError-' + id);
    if (!cell || !textEl || !input) return;

    const newTitle = (input.value || '').trim();
    const oldTitle = cell.dataset.title || textEl.textContent.trim();
    const oldSlug = cell.dataset.slug || '';
    const updateSlug = Boolean(slugChk && slugChk.checked);

    if (!newTitle) {
      if (errEl) { errEl.textContent = 'Design name cannot be empty.'; errEl.style.display = 'block'; }
      input.focus();
      return;
    }
    if (newTitle.length > 200) {
      if (errEl) { errEl.textContent = 'Max 200 characters allowed.'; errEl.style.display = 'block'; }
      input.focus();
      return;
    }
    if (newTitle === oldTitle && !updateSlug) {
      cancelNameEdit(id);
      return;
    }

    // Optimistic UI update
    textEl.textContent = newTitle;
    cell.dataset.title = newTitle;
    if (errEl) { errEl.style.display = 'none'; }
    cancelNameEdit(id);

    try {
      const data = await postJson(`/admin/api/designs/${id}/inline-update`, {
        field: 'name',
        title: newTitle,
        updateSlug
      });
      if (data && data.success) {
        cell.dataset.title = data.title;
        cell.dataset.slug = data.slug || oldSlug;
        textEl.textContent = data.title;
        input.value = data.title;
        const row = document.getElementById('designRow-' + id);
        if (row) {
          row.querySelectorAll('[data-title]').forEach(el => { el.dataset.title = data.title; });
          const viewLink = row.querySelector('a[title="View on Site"]');
          if (viewLink && data.slug) viewLink.href = '/design/' + data.slug;
        }
        showToast('Saved');
      } else {
        // Rollback
        textEl.textContent = oldTitle;
        cell.dataset.title = oldTitle;
        cell.dataset.slug = oldSlug;
        startNameEdit(id);
        if (errEl) { errEl.textContent = (data && data.message) || 'Failed to update name.'; errEl.style.display = 'block'; }
        showToast((data && data.message) || 'Failed to save name.', true);
      }
    } catch (err) {
      textEl.textContent = oldTitle;
      cell.dataset.title = oldTitle;
      startNameEdit(id);
      if (errEl) { errEl.textContent = 'Network error saving name.'; errEl.style.display = 'block'; }
      showToast('Network error saving name.', true);
    }
  }

  // ---------------------------------------------------------------------------
  // 3. SKU INLINE EDIT (with Uniqueness Check)
  // ---------------------------------------------------------------------------
  function startSkuEdit(id) {
    closeActivePopover();
    const cell = document.getElementById('skuCell-' + id);
    const disp = document.getElementById('skuDisplay-' + id);
    const box = document.getElementById('skuEditBox-' + id);
    const input = document.getElementById('skuInput-' + id);
    const err = document.getElementById('skuError-' + id);
    if (!cell || !disp || !box || !input) return;

    input.value = cell.dataset.sku || document.getElementById('skuText-' + id)?.textContent.trim() || '';
    if (err) { err.style.display = 'none'; err.textContent = ''; }
    disp.style.display = 'none';
    box.style.display = 'flex';
    input.focus();
    input.select();
  }

  function cancelSkuEdit(id) {
    const cell = document.getElementById('skuCell-' + id);
    const disp = document.getElementById('skuDisplay-' + id);
    const box = document.getElementById('skuEditBox-' + id);
    const input = document.getElementById('skuInput-' + id);
    const err = document.getElementById('skuError-' + id);
    if (input && cell) input.value = cell.dataset.sku || '';
    if (err) { err.style.display = 'none'; err.textContent = ''; }
    if (box) box.style.display = 'none';
    if (disp) disp.style.display = 'inline-flex';
  }

  function handleSkuKey(event, id) {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveSkuEdit(id);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelSkuEdit(id);
    }
  }

  async function saveSkuEdit(id) {
    const cell = document.getElementById('skuCell-' + id);
    const textEl = document.getElementById('skuText-' + id);
    const input = document.getElementById('skuInput-' + id);
    const errEl = document.getElementById('skuError-' + id);
    if (!cell || !textEl || !input) return;

    const newSku = (input.value || '').trim();
    const oldSku = cell.dataset.sku || textEl.textContent.trim();

    if (!newSku) {
      if (errEl) { errEl.textContent = 'SKU cannot be empty.'; errEl.style.display = 'block'; }
      input.focus();
      return;
    }
    if (newSku === oldSku) {
      cancelSkuEdit(id);
      return;
    }

    // Optimistic update
    textEl.textContent = newSku;
    cell.dataset.sku = newSku;
    if (errEl) errEl.style.display = 'none';
    cancelSkuEdit(id);

    try {
      const data = await postJson(`/admin/api/designs/${id}/inline-update`, {
        field: 'sku',
        sku: newSku
      });
      if (data && data.success) {
        cell.dataset.sku = data.sku;
        textEl.textContent = data.sku;
        input.value = data.sku;
        showToast('Saved');
      } else {
        // Rollback cleanly and reopen with inline duplicate error
        textEl.textContent = oldSku;
        cell.dataset.sku = oldSku;
        startSkuEdit(id);
        input.value = newSku;
        const msg = (data && data.message) || 'Duplicate or invalid SKU.';
        if (errEl) { errEl.textContent = msg; errEl.style.display = 'block'; }
        showToast(msg, true);
      }
    } catch (_) {
      textEl.textContent = oldSku;
      cell.dataset.sku = oldSku;
      startSkuEdit(id);
      if (errEl) { errEl.textContent = 'Network error saving SKU.'; errEl.style.display = 'block'; }
      showToast('Network error saving SKU.', true);
    }
  }

  // ---------------------------------------------------------------------------
  // 4. SEARCHABLE CATEGORY DROPDOWN POPOVER
  // ---------------------------------------------------------------------------
  function openCategoryPopover(id, triggerEl) {
    const cell = document.getElementById('catCell-' + id);
    const pill = document.getElementById('catPill-' + id);
    if (!cell || !pill) return;

    const categories = Array.isArray(window.ADMIN_CATEGORIES) ? window.ADMIN_CATEGORIES : [];
    const curCatId = String(cell.dataset.catId || '');
    const pop = createAnchoredPopover(triggerEl, 240);

    pop.innerHTML = `
      <div style="margin-bottom: 8px;">
        <input type="text" data-cat-search="1" placeholder="Search categories..." style="width: 100%; height: 32px; padding: 0 10px; border: 1px solid var(--admin-border, #E2D7CB); border-radius: 8px; font-size: 0.8rem; box-sizing: border-box;">
      </div>
      <div data-cat-list="1" style="max-height: 210px; overflow-y: auto; display: flex; flex-direction: column; gap: 3px;"></div>
    `;

    const searchInput = pop.querySelector('[data-cat-search="1"]');
    const listBox = pop.querySelector('[data-cat-list="1"]');

    function renderList(filterText) {
      const q = (filterText || '').trim().toLowerCase();
      const matched = categories.filter(c => !q || String(c.name).toLowerCase().includes(q));
      if (matched.length === 0) {
        listBox.innerHTML = '<div style="padding: 8px; font-size: 0.78rem; color: var(--admin-text-muted); text-align: center;">No matching categories</div>';
        return;
      }
      listBox.innerHTML = matched.map(c => {
        const isCur = String(c.id) === curCatId;
        return `<button type="button" data-cat-id="${c.id}" data-cat-name="${escapeHtml(c.name)}" style="width: 100%; text-align: left; padding: 7px 10px; border-radius: 7px; border: none; background: ${isCur ? '#FAF0E8' : 'transparent'}; color: ${isCur ? 'var(--admin-primary, #B8402A)' : 'var(--admin-text-dark, #231815)'}; font-weight: ${isCur ? '700' : '500'}; font-size: 0.8rem; cursor: pointer; display: flex; align-items: center; justify-content: space-between;">
          <span>${escapeHtml(c.name)}</span>
          ${isCur ? '<i class="fa-solid fa-check" style="font-size: 0.72rem;"></i>' : ''}
        </button>`;
      }).join('');

      listBox.querySelectorAll('button[data-cat-id]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const nextId = btn.dataset.catId;
          const nextName = btn.dataset.catName;
          const oldId = cell.dataset.catId;
          const oldName = cell.dataset.catName || pill.textContent.trim();
          const oldClass = pill.className;

          closeActivePopover();
          if (nextId === String(oldId)) return;

          // Optimistic update
          cell.dataset.catId = nextId;
          cell.dataset.catName = nextName;
          pill.textContent = nextName;
          pill.className = 'cat-tag ' + getCategoryBadgeClass(nextName);

          try {
            const data = await postJson(`/admin/api/designs/${id}/inline-update`, {
              field: 'category',
              category_id: nextId
            });
            if (data && data.success) {
              cell.dataset.catId = String(data.category_id);
              cell.dataset.catName = data.category_name;
              pill.textContent = data.category_name;
              pill.className = 'cat-tag ' + getCategoryBadgeClass(data.category_name);
              showToast('Saved');
            } else {
              cell.dataset.catId = oldId;
              cell.dataset.catName = oldName;
              pill.textContent = oldName;
              pill.className = oldClass;
              showToast((data && data.message) || 'Unable to update category.', true);
            }
          } catch (_) {
            cell.dataset.catId = oldId;
            cell.dataset.catName = oldName;
            pill.textContent = oldName;
            pill.className = oldClass;
            showToast('Network error updating category.', true);
          }
        });
      });
    }

    renderList('');
    searchInput.addEventListener('input', () => renderList(searchInput.value));
    searchInput.focus();
  }

  // ---------------------------------------------------------------------------
  // 5. FORMAT & DOWNLOAD FILES QUICK POPOVER (Shared by Format & Files columns)
  // ---------------------------------------------------------------------------
  function renderRowFormatAndFiles(id, formatsStr, files) {
    const pillsWrap = document.getElementById('formatPills-' + id);
    if (pillsWrap) {
      const fmtList = formatsStr ? String(formatsStr).split(',').map(s => s.trim()).filter(Boolean) : [];
      if (fmtList.length > 0) {
        pillsWrap.innerHTML = fmtList.map(fmt => `<span class="fmt-pill">${escapeHtml(fmt)}</span>`).join('');
      } else {
        pillsWrap.innerHTML = '<span style="font-size: 0.75rem; color: var(--admin-text-muted);">None</span>';
      }
    }

    const badgeWrap = document.getElementById('filesBadgeWrap-' + id);
    if (badgeWrap) {
      const list = Array.isArray(files) ? files : [];
      if (list.length > 0) {
        const totalBytes = list.reduce((s, f) => s + (parseInt(f.file_size, 10) || 0), 0);
        let sizeTxt = '';
        if (totalBytes >= 1024 * 1024) sizeTxt = ` (${(totalBytes / (1024 * 1024)).toFixed(1)} MB)`;
        else if (totalBytes >= 1024) sizeTxt = ` (${Math.round(totalBytes / 1024)} KB)`;
        else if (totalBytes > 0) sizeTxt = ` (${totalBytes} B)`;
        const label = list.length > 1 ? `${list.length} files` : 'ZIP';
        badgeWrap.innerHTML = `<span class="badge" style="background: #E8F5E9; color: #2E7D32; font-size: 0.74rem; font-weight: 700; padding: 4px 8px; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;" title="${escapeHtml(list[0].original_name)}"><i class="fa-solid fa-check"></i> ${label}${sizeTxt}</span>`;
      } else {
        badgeWrap.innerHTML = `<span class="badge" style="background: #FFEBEE; color: #C62828; font-size: 0.74rem; font-weight: 700; padding: 4px 8px; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;"><i class="fa-solid fa-xmark"></i> No file</span>`;
      }
    }
  }

  async function uploadMachineFileChunked(designId, file, replaceFileId, statusCb) {
    let csrf = await refreshCsrfToken();
    const uploadId = 'inl_' + designId + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));

    for (let idx = 0; idx < totalChunks; idx++) {
      if (statusCb) statusCb(`Uploading chunk ${idx + 1}/${totalChunks}...`);
      const blob = file.slice(idx * CHUNK_SIZE, Math.min(file.size, (idx + 1) * CHUNK_SIZE));

      let uploaded = false;
      for (let attempt = 0; attempt < 2 && !uploaded; attempt++) {
        const fd = new FormData();
        fd.append('_csrf', csrf);
        fd.append('uploadId', uploadId);
        fd.append('chunkIndex', String(idx));
        fd.append('totalChunks', String(totalChunks));
        fd.append('chunk', blob, file.name);

        const res = await fetch('/admin/api/designs/upload-chunk', {
          method: 'POST',
          headers: { 'Accept': 'application/json', 'X-CSRF-Token': csrf },
          body: fd
        });
        if ((res.status === 401 || res.status === 403) && attempt === 0) {
          csrf = await refreshCsrfToken();
          continue;
        }
        const cData = await res.json().catch(() => ({}));
        if (!res.ok || !cData.success) {
          throw new Error(cData.message || `Failed uploading chunk ${idx + 1}`);
        }
        uploaded = true;
      }
    }

    if (statusCb) statusCb('Finalizing file...');
    const compPayload = {
      uploadId,
      totalChunks,
      originalName: file.name,
      fileKind: 'machine',
      designId: Number(designId),
      replaceFileId: replaceFileId ? Number(replaceFileId) : undefined
    };
    const completeData = await postJson('/admin/api/designs/upload-complete', compPayload);
    if (!completeData || !completeData.success) {
      throw new Error((completeData && completeData.message) || 'Failed completing upload.');
    }
    return completeData;
  }

  async function openFilesPopover(id, triggerEl) {
    const anchor = triggerEl || document.getElementById('filesCell-' + id) || document.getElementById('formatCell-' + id);
    const pop = createAnchoredPopover(anchor, 470);
    pop.innerHTML = `<div style="padding: 16px; text-align: center; font-size: 0.84rem; color: var(--admin-text-muted);"><i class="fa-solid fa-spinner fa-spin"></i> Loading download files...</div>`;

    async function loadAndRender() {
      const res = await fetch(`/admin/api/designs/${id}/files`, { headers: { 'Accept': 'application/json' } });
      const data = await res.json();
      if (!res.ok || !data.success) {
        pop.innerHTML = `<div style="padding: 12px; color: #C62828; font-size: 0.82rem;">${escapeHtml((data && data.message) || 'Unable to load files.')}</div>`;
        return;
      }

      renderRowFormatAndFiles(id, data.formats, data.files);
      const files = data.files || [];

      const rowsHtml = files.length > 0
        ? files.map(f => `
          <div data-file-row="${f.id}" style="border: 1px solid #ECE4D8; border-radius: 10px; padding: 8px 10px; background: #FAF8F5; margin-bottom: 8px;">
            <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px;">
              <div style="min-width: 0; flex: 1;">
                <div style="font-size: 0.78rem; font-weight: 600; color: var(--admin-text-dark); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escapeHtml(f.original_name)}">
                  <i class="fa-solid fa-file-zipper" style="color: var(--admin-primary); margin-right: 4px;"></i>${escapeHtml(f.original_name)}
                </div>
                <span style="font-size: 0.68rem; color: var(--admin-text-muted);">${escapeHtml(f.file_format)} &bull; ${escapeHtml(f.size_formatted)}</span>
              </div>
              <div style="display: inline-flex; gap: 4px; flex-shrink: 0;">
                <input type="file" data-replace-input="${f.id}" accept=".zip,.rar,.dst,.pes,.jef,.exp" style="display: none;">
                <button type="button" data-replace-btn="${f.id}" style="height: 26px; padding: 0 8px; border-radius: 6px; border: 1px solid #FDE68A; background: #FFFBEB; color: #B45309; font-size: 0.7rem; font-weight: 600; cursor: pointer;" title="Replace this file"><i class="fa-solid fa-rotate"></i> Replace</button>
                <button type="button" data-remove-btn="${f.id}" data-file-name="${escapeHtml(f.original_name)}" style="height: 26px; width: 26px; border-radius: 6px; border: 1px solid #FFCDD2; background: #FFEBEE; color: #C62828; font-size: 0.72rem; cursor: pointer;" title="Remove file"><i class="fa-regular fa-trash-can"></i></button>
              </div>
            </div>
            <div style="display: flex; align-items: center; gap: 6px;">
              <input type="text" data-label-input="${f.id}" value="${escapeHtml(f.format_label || f.display_label || '')}" placeholder="Format / Type Label (e.g. JEF (USHA 450E) 1)" style="flex: 1; height: 28px; padding: 0 8px; font-size: 0.76rem; border: 1px solid var(--admin-border); border-radius: 6px; background: #FFF;">
              <button type="button" data-save-label="${f.id}" style="height: 28px; padding: 0 10px; border-radius: 6px; border: none; background: #2E7D32; color: #FFF; font-size: 0.72rem; font-weight: 600; cursor: pointer;" title="Save Format Label"><i class="fa-solid fa-check"></i> Save</button>
            </div>
          </div>
        `).join('')
        : '<div style="padding: 14px; text-align: center; font-size: 0.8rem; color: var(--admin-text-muted); border: 1px dashed var(--admin-border); border-radius: 10px; margin-bottom: 10px;">No download files uploaded yet.</div>';

      pop.innerHTML = `
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; border-bottom: 1px solid #EFE7DD; padding-bottom: 8px;">
          <div style="min-width: 0;">
            <strong style="font-size: 0.88rem; color: var(--admin-text-dark); display: block;">Download Files &amp; Format Labels</strong>
            <span style="font-size: 0.72rem; color: var(--admin-text-muted);">${escapeHtml(data.title)} (#${id})</span>
          </div>
          <button type="button" data-close-pop="1" style="background: none; border: none; font-size: 1.2rem; color: var(--admin-text-muted); cursor: pointer;">&times;</button>
        </div>
        <div style="max-height: 260px; overflow-y: auto; padding-right: 2px;">${rowsHtml}</div>
        <div data-files-status="1" style="display: none; font-size: 0.75rem; font-weight: 600; color: #1E40AF; background: #EFF6FF; border: 1px solid #BFDBFE; border-radius: 8px; padding: 6px 10px; margin: 6px 0;"></div>
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; padding-top: 8px; border-top: 1px solid #EFE7DD;">
          <input type="file" data-add-file-input="1" accept=".zip,.rar,.dst,.pes,.jef,.exp" style="display: none;">
          <button type="button" data-add-file-btn="1" style="height: 32px; padding: 0 12px; border-radius: 8px; border: 1px dashed var(--admin-primary); background: #FAF0E8; color: var(--admin-primary); font-size: 0.78rem; font-weight: 600; cursor: pointer;">
            <i class="fa-solid fa-plus"></i> Add New File
          </button>
          <button type="button" data-close-pop="1" style="height: 32px; padding: 0 14px; border-radius: 8px; border: 1px solid var(--admin-border); background: #FFF; font-size: 0.78rem; font-weight: 600; cursor: pointer;">Done</button>
        </div>
      `;

      const statusBox = pop.querySelector('[data-files-status="1"]');
      const setStatus = (txt, isErr = false) => {
        statusBox.textContent = txt;
        statusBox.style.display = txt ? 'block' : 'none';
        statusBox.style.color = isErr ? '#991B1B' : '#1E40AF';
        statusBox.style.background = isErr ? '#FEF2F2' : '#EFF6FF';
        statusBox.style.borderColor = isErr ? '#FCA5A5' : '#BFDBFE';
      };

      pop.querySelectorAll('[data-close-pop="1"]').forEach(b => b.addEventListener('click', closeActivePopover));

      // Inline format label save
      pop.querySelectorAll('[data-save-label]').forEach(btn => {
        const fid = btn.dataset.saveLabel;
        const inp = pop.querySelector(`[data-label-input="${fid}"]`);
        const doSave = async () => {
          const val = (inp.value || '').trim();
          if (files.length >= 2 && !val) {
            setStatus('Each file must have a Format/Type Label when 2 or more files exist.', true);
            inp.focus();
            return;
          }
          if (files.length >= 2) {
            const dup = files.some(o => String(o.id) !== String(fid) && (o.format_label || o.display_label || '').trim().toLowerCase() === val.toLowerCase());
            if (dup) {
              setStatus(`Duplicate label "${val}". Each file needs a unique label.`, true);
              inp.focus();
              return;
            }
          }
          btn.disabled = true;
          const resp = await postJson(`/admin/api/designs/${id}/files/update-label/${fid}`, { format_label: val });
          btn.disabled = false;
          if (resp && resp.success) {
            showToast('Saved format label');
            await loadAndRender();
          } else {
            setStatus((resp && resp.message) || 'Failed updating format label.', true);
          }
        };
        btn.addEventListener('click', doSave);
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); doSave(); }
        });
      });

      // Single-file replace via chunked uploader
      pop.querySelectorAll('[data-replace-btn]').forEach(btn => {
        const fid = btn.dataset.replaceBtn;
        const finp = pop.querySelector(`[data-replace-input="${fid}"]`);
        btn.addEventListener('click', () => finp.click());
        finp.addEventListener('change', async () => {
          const file = finp.files && finp.files[0];
          if (!file) return;
          btn.disabled = true;
          try {
            await uploadMachineFileChunked(id, file, fid, (msg) => setStatus(msg));
            showToast('File replaced');
            await loadAndRender();
          } catch (err) {
            setStatus(err.message || 'Replace failed.', true);
            btn.disabled = false;
          }
        });
      });

      // Remove file
      pop.querySelectorAll('[data-remove-btn]').forEach(btn => {
        btn.addEventListener('click', async () => {
          const fid = btn.dataset.removeBtn;
          const fname = btn.dataset.fileName || 'this file';
          if (!confirm(`Remove "${fname}" from this design?`)) return;
          btn.disabled = true;
          const resp = await postJson(`/admin/api/designs/${id}/files/delete/${fid}`, {});
          if (resp && resp.success) {
            showToast('File removed');
            await loadAndRender();
          } else {
            setStatus((resp && resp.message) || 'Unable to remove file.', true);
            btn.disabled = false;
          }
        });
      });

      // Add new file via chunked uploader
      const addBtn = pop.querySelector('[data-add-file-btn="1"]');
      const addInp = pop.querySelector('[data-add-file-input="1"]');
      addBtn.addEventListener('click', () => addInp.click());
      addInp.addEventListener('change', async () => {
        const file = addInp.files && addInp.files[0];
        if (!file) return;
        addBtn.disabled = true;
        try {
          await uploadMachineFileChunked(id, file, null, (msg) => setStatus(msg));
          showToast('File added');
          await loadAndRender();
        } catch (err) {
          setStatus(err.message || 'Failed uploading file.', true);
          addBtn.disabled = false;
        }
      });
    }

    try {
      await loadAndRender();
    } catch (err) {
      pop.innerHTML = `<div style="padding: 12px; color: #C62828; font-size: 0.82rem;">${escapeHtml(err.message || 'Failed loading files.')}</div>`;
    }
  }

  // ---------------------------------------------------------------------------
  // 6. INLINE PRICE & % OFF RECALCULATION
  // ---------------------------------------------------------------------------
  function startPriceEdit(id) {
    closeActivePopover();
    const cell = document.getElementById('priceCell-' + id);
    const disp = cell ? cell.querySelector('.price-display-wrapper') : null;
    const box = document.getElementById('priceEditBox-' + id);
    const sellInp = document.getElementById('priceInput-' + id);
    const mrpInp = document.getElementById('mrpInput-' + id);
    if (!cell || !disp || !box || !sellInp) return;

    sellInp.value = cell.dataset.price || '0';
    if (mrpInp) mrpInp.value = cell.dataset.mrp || sellInp.value;
    disp.style.display = 'none';
    box.style.display = 'inline-flex';
    sellInp.focus();
    sellInp.select();
  }

  function cancelPriceEdit(id) {
    const cell = document.getElementById('priceCell-' + id);
    const disp = cell ? cell.querySelector('.price-display-wrapper') : null;
    const box = document.getElementById('priceEditBox-' + id);
    const sellInp = document.getElementById('priceInput-' + id);
    const mrpInp = document.getElementById('mrpInput-' + id);
    if (sellInp && cell) sellInp.value = cell.dataset.price || '0';
    if (mrpInp && cell) mrpInp.value = cell.dataset.mrp || sellInp.value;
    if (box) box.style.display = 'none';
    if (disp) disp.style.display = 'inline-flex';
  }

  function handlePriceKey(event, id) {
    if (event.key === 'Enter') {
      event.preventDefault();
      savePriceEdit(id);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelPriceEdit(id);
    }
  }

  function applyPriceDom(id, newSelling, newMrp) {
    const cell = document.getElementById('priceCell-' + id);
    const priceValEl = document.getElementById('priceVal-' + id);
    const mrpLineEl = document.getElementById('mrpLine-' + id);
    const discountBadgeEl = document.getElementById('discountBadge-' + id);

    if (cell) {
      cell.dataset.price = String(newSelling);
      cell.dataset.mrp = String(newMrp);
    }
    if (priceValEl) priceValEl.textContent = newSelling;
    if (newMrp > newSelling && newMrp > 0) {
      const pct = Math.round(((newMrp - newSelling) / newMrp) * 100);
      if (mrpLineEl) { mrpLineEl.textContent = `₹${newMrp}`; mrpLineEl.style.display = 'inline'; }
      if (discountBadgeEl) {
        discountBadgeEl.textContent = `${pct}% OFF`;
        discountBadgeEl.style.color = '#C62828';
        discountBadgeEl.style.fontWeight = '600';
      }
    } else {
      if (mrpLineEl) mrpLineEl.style.display = 'none';
      if (discountBadgeEl) {
        discountBadgeEl.textContent = 'Regular';
        discountBadgeEl.style.color = 'var(--admin-text-muted)';
        discountBadgeEl.style.fontWeight = '500';
      }
    }
  }

  async function savePriceEdit(id) {
    const cell = document.getElementById('priceCell-' + id);
    const sellInp = document.getElementById('priceInput-' + id);
    const mrpInp = document.getElementById('mrpInput-' + id);
    if (!cell || !sellInp) return;

    const newSelling = parseFloat(sellInp.value);
    let newMrp = mrpInp ? parseFloat(mrpInp.value) : parseFloat(cell.dataset.mrp || sellInp.value);
    if (isNaN(newSelling) || newSelling <= 0) {
      showToast('Selling price must be greater than 0.', true);
      sellInp.focus();
      return;
    }
    if (isNaN(newMrp) || newMrp <= 0 || newMrp < newSelling) {
      newMrp = newSelling;
    }

    const oldSelling = parseFloat(cell.dataset.price || '0');
    const oldMrp = parseFloat(cell.dataset.mrp || '0');
    if (newSelling === oldSelling && newMrp === oldMrp) {
      cancelPriceEdit(id);
      return;
    }

    // Optimistic update
    applyPriceDom(id, newSelling, newMrp);
    cancelPriceEdit(id);

    try {
      const data = await postJson(`/admin/api/designs/${id}/inline-price`, {
        sale_price: newSelling,
        mrp: newMrp
      });
      if (data && data.success) {
        applyPriceDom(id, data.new_price, data.new_mrp);
        showToast('Saved');
      } else {
        applyPriceDom(id, oldSelling, oldMrp);
        showToast((data && data.message) || 'Failed updating price.', true);
      }
    } catch (_) {
      applyPriceDom(id, oldSelling, oldMrp);
      showToast('Network error updating price.', true);
    }
  }

  // ---------------------------------------------------------------------------
  // 7. STITCH COUNT POPOVER (Auto/Manual Rule)
  // ---------------------------------------------------------------------------
  function renderStitchesDisplay(id, s) {
    const cell = document.getElementById('stitchCell-' + id);
    const disp = document.getElementById('stitchDisplay-' + id);
    if (!cell || !disp) return;

    const f = s.stitch_count_front ? Number(s.stitch_count_front) : null;
    const b = s.stitch_count_back ? Number(s.stitch_count_back) : null;
    const sl = s.stitch_count_sleeve ? Number(s.stitch_count_sleeve) : null;
    const tot = s.stitch_count_total ? Number(s.stitch_count_total) : null;
    const manual = Boolean(s.stitch_total_manual);

    cell.dataset.front = f !== null ? String(f) : '';
    cell.dataset.back = b !== null ? String(b) : '';
    cell.dataset.sleeve = sl !== null ? String(sl) : '';
    cell.dataset.total = tot !== null ? String(tot) : '';
    cell.dataset.manual = manual ? '1' : '0';

    if (tot !== null && tot > 0) {
      const parts = [];
      if (f !== null) parts.push('F: ' + f.toLocaleString('en-IN'));
      if (b !== null) parts.push('B: ' + b.toLocaleString('en-IN'));
      if (sl !== null) parts.push('S: ' + sl.toLocaleString('en-IN'));
      disp.innerHTML = `
        <div style="font-size: 0.88rem; font-weight: 700; color: var(--admin-text-dark); display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;">
          <span>${tot.toLocaleString('en-IN')}</span>
          ${manual ? '<span style="font-size: 0.65rem; background: #FFF8E1; color: #F57F17; border: 1px solid #FFE082; padding: 1px 4px; border-radius: 4px; font-weight: 600;">Manual</span>' : ''}
        </div>
        ${parts.length > 0 ? `<div style="font-size: 0.72rem; color: var(--admin-text-muted); margin-top: 2px; white-space: nowrap; line-height: 1.3;">${parts.join(' &middot; ')}</div>` : ''}
      `;
    } else {
      disp.innerHTML = '<span style="color: var(--admin-text-muted); font-size: 0.84rem;">-</span>';
    }
  }

  function openStitchesPopover(id, triggerEl) {
    const cell = document.getElementById('stitchCell-' + id);
    if (!cell) return;

    const oldState = {
      stitch_count_front: cell.dataset.front ? Number(cell.dataset.front) : null,
      stitch_count_back: cell.dataset.back ? Number(cell.dataset.back) : null,
      stitch_count_sleeve: cell.dataset.sleeve ? Number(cell.dataset.sleeve) : null,
      stitch_count_total: cell.dataset.total ? Number(cell.dataset.total) : null,
      stitch_total_manual: cell.dataset.manual === '1' ? 1 : 0
    };

    const pop = createAnchoredPopover(triggerEl, 290);
    pop.innerHTML = `
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
        <strong style="font-size: 0.86rem; color: var(--admin-text-dark);">Edit Stitch Counts</strong>
        <button type="button" data-close-pop="1" style="background: none; border: none; font-size: 1.15rem; color: var(--admin-text-muted); cursor: pointer;">&times;</button>
      </div>
      <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; margin-bottom: 8px;">
        <div>
          <label style="font-size: 0.7rem; font-weight: 600; color: var(--admin-text-muted); display: block;">Front</label>
          <input type="number" min="0" max="10000000" step="1" data-sf="1" value="${escapeHtml(cell.dataset.front || '')}" style="width: 100%; height: 30px; padding: 0 6px; border: 1px solid var(--admin-border); border-radius: 6px; font-size: 0.8rem;">
        </div>
        <div>
          <label style="font-size: 0.7rem; font-weight: 600; color: var(--admin-text-muted); display: block;">Back</label>
          <input type="number" min="0" max="10000000" step="1" data-sb="1" value="${escapeHtml(cell.dataset.back || '')}" style="width: 100%; height: 30px; padding: 0 6px; border: 1px solid var(--admin-border); border-radius: 6px; font-size: 0.8rem;">
        </div>
        <div>
          <label style="font-size: 0.7rem; font-weight: 600; color: var(--admin-text-muted); display: block;">Sleeve</label>
          <input type="number" min="0" max="10000000" step="1" data-ss="1" value="${escapeHtml(cell.dataset.sleeve || '')}" style="width: 100%; height: 30px; padding: 0 6px; border: 1px solid var(--admin-border); border-radius: 6px; font-size: 0.8rem;">
        </div>
      </div>
      <div style="margin-bottom: 8px;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 3px;">
          <label style="font-size: 0.72rem; font-weight: 700; color: var(--admin-text-dark);">Total Stitches</label>
          <label style="font-size: 0.7rem; color: var(--admin-text-muted); cursor: pointer; display: inline-flex; align-items: center; gap: 4px;">
            <input type="checkbox" data-sm="1" ${oldState.stitch_total_manual ? 'checked' : ''}> Manual total
          </label>
        </div>
        <input type="number" min="0" max="10000000" step="1" data-st="1" value="${escapeHtml(cell.dataset.total || '')}" ${oldState.stitch_total_manual ? '' : 'readonly'} style="width: 100%; height: 32px; padding: 0 8px; border: 1px solid var(--admin-border); border-radius: 6px; font-size: 0.84rem; font-weight: 700; background: ${oldState.stitch_total_manual ? '#FFF' : '#F4EFEA'};">
      </div>
      <div data-err="1" style="display: none; font-size: 0.72rem; color: #C62828; font-weight: 600; margin-bottom: 6px;"></div>
      <div style="display: flex; gap: 6px; justify-content: flex-end;">
        <button type="button" data-close-pop="1" style="height: 30px; padding: 0 10px; border-radius: 6px; border: 1px solid var(--admin-border); background: #FFF; font-size: 0.76rem; font-weight: 600; cursor: pointer;">Cancel</button>
        <button type="button" data-save="1" style="height: 30px; padding: 0 12px; border-radius: 6px; border: none; background: #2E7D32; color: #FFF; font-size: 0.76rem; font-weight: 600; cursor: pointer;">Save</button>
      </div>
    `;

    const sf = pop.querySelector('[data-sf="1"]');
    const sb = pop.querySelector('[data-sb="1"]');
    const ss = pop.querySelector('[data-ss="1"]');
    const st = pop.querySelector('[data-st="1"]');
    const sm = pop.querySelector('[data-sm="1"]');
    const saveBtn = pop.querySelector('[data-save="1"]');
    const errEl = pop.querySelector('[data-err="1"]');

    pop.querySelectorAll('[data-close-pop="1"]').forEach(b => b.addEventListener('click', closeActivePopover));

    function recomputeAuto() {
      if (sm.checked) {
        st.readOnly = false;
        st.style.background = '#FFFFFF';
        return;
      }
      st.readOnly = true;
      st.style.background = '#F4EFEA';
      const f = sf.value.trim() ? parseInt(sf.value, 10) : 0;
      const b = sb.value.trim() ? parseInt(sb.value, 10) : 0;
      const s = ss.value.trim() ? parseInt(ss.value, 10) : 0;
      const hasAny = sf.value.trim() !== '' || sb.value.trim() !== '' || ss.value.trim() !== '';
      st.value = (hasAny && (f + b + s) > 0) ? String(f + b + s) : '';
    }

    [sf, sb, ss].forEach(el => el.addEventListener('input', recomputeAuto));
    sm.addEventListener('change', recomputeAuto);

    async function doSave() {
      const fRaw = sf.value.trim();
      const bRaw = sb.value.trim();
      const sRaw = ss.value.trim();
      const tRaw = st.value.trim();

      for (const [val, label] of [[fRaw, 'Front'], [bRaw, 'Back'], [sRaw, 'Sleeve'], [tRaw, 'Total']]) {
        if (val !== '' && (!/^\d+$/.test(val) || Number(val) > 10000000)) {
          errEl.textContent = `${label} stitches must be a whole number up to 10,000,000.`;
          errEl.style.display = 'block';
          return;
        }
      }

      const nextState = {
        stitch_count_front: fRaw ? parseInt(fRaw, 10) : null,
        stitch_count_back: bRaw ? parseInt(bRaw, 10) : null,
        stitch_count_sleeve: sRaw ? parseInt(sRaw, 10) : null,
        stitch_count_total: tRaw ? parseInt(tRaw, 10) : null,
        stitch_total_manual: sm.checked ? 1 : 0
      };

      closeActivePopover();
      renderStitchesDisplay(id, nextState);

      try {
        const data = await postJson(`/admin/api/designs/${id}/inline-update`, {
          field: 'stitches',
          front: nextState.stitch_count_front,
          back: nextState.stitch_count_back,
          sleeve: nextState.stitch_count_sleeve,
          total: nextState.stitch_count_total,
          stitch_total_manual: nextState.stitch_total_manual ? '1' : '0'
        });
        if (data && data.success) {
          renderStitchesDisplay(id, data);
          showToast('Saved');
        } else {
          renderStitchesDisplay(id, oldState);
          showToast((data && data.message) || 'Unable to save stitches.', true);
        }
      } catch (_) {
        renderStitchesDisplay(id, oldState);
        showToast('Network error saving stitches.', true);
      }
    }

    saveBtn.addEventListener('click', doSave);
    pop.querySelectorAll('input[type="number"]').forEach(el => {
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); doSave(); }
      });
    });
    sf.focus();
  }

  // ---------------------------------------------------------------------------
  // 8. STATUS TOGGLE (with instant feedback & rollback)
  // ---------------------------------------------------------------------------
  async function toggleStatus(id, checkbox) {
    if (!checkbox) return;
    const prevChecked = !checkbox.checked;
    const label = document.getElementById('statusLabel-' + id);

    const setLabelUi = (active) => {
      if (label) {
        label.textContent = active ? 'Active' : 'Inactive';
        label.style.color = active ? '#2E7D32' : 'var(--admin-text-muted)';
      }
    };

    // Optimistic UI update
    setLabelUi(checkbox.checked);

    try {
      const data = await postJson(`/admin/designs/toggle-status/${id}`, {});
      if (data && data.success) {
        const isAct = Boolean(data.is_active);
        checkbox.checked = isAct;
        setLabelUi(isAct);
        showToast('Saved');
      } else {
        checkbox.checked = prevChecked;
        setLabelUi(prevChecked);
        showToast((data && data.message) || 'Unable to update status.', true);
      }
    } catch (_) {
      checkbox.checked = prevChecked;
      setLabelUi(prevChecked);
      showToast('Network error updating status.', true);
    }
  }

  window.inlineDesigns = {
    openPreviewPopover,
    startNameEdit,
    cancelNameEdit,
    saveNameEdit,
    handleNameKey,
    startSkuEdit,
    cancelSkuEdit,
    saveSkuEdit,
    handleSkuKey,
    openCategoryPopover,
    openFilesPopover,
    startPriceEdit,
    cancelPriceEdit,
    savePriceEdit,
    handlePriceKey,
    openStitchesPopover,
    toggleStatus
  };
})(window, document);
