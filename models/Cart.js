const db = require('../config/db');
const Design = require('./Design');

const fallbackCarts = new Map(); // key: userId or sessionId

class Cart {
  static async getCart(userId, sessionId) {
    if (db.isConnected()) {
      try {
        let sql, params;
        if (userId) {
          sql = `
            SELECT ci.id as cart_item_id, ci.design_id, ci.selected_file_id, ci.variant_id, ci.created_at,
                   df.format_label, df.label as file_label, df.file_format, df.file_name, df.original_name, df.format_group,
                   dfv.variant_name, dfv.variant_group,
                   d.title, d.slug, d.price, d.sale_price, d.hoop_size, d.formats,
                   (SELECT image_url FROM design_images WHERE design_id = d.id ORDER BY is_primary DESC, id ASC LIMIT 1) as primary_image
            FROM cart_items ci
            JOIN designs d ON ci.design_id = d.id
            LEFT JOIN design_files df ON ci.selected_file_id = df.id
            LEFT JOIN design_file_variants dfv ON (ci.selected_file_id IS NULL AND ci.variant_id = dfv.id)
            WHERE ci.user_id = ?
          `;
          params = [userId];
        } else {
          sql = `
            SELECT ci.id as cart_item_id, ci.design_id, ci.selected_file_id, ci.variant_id, ci.created_at,
                   df.format_label, df.label as file_label, df.file_format, df.file_name, df.original_name, df.format_group,
                   dfv.variant_name, dfv.variant_group,
                   d.title, d.slug, d.price, d.sale_price, d.hoop_size, d.formats,
                   (SELECT image_url FROM design_images WHERE design_id = d.id ORDER BY is_primary DESC, id ASC LIMIT 1) as primary_image
            FROM cart_items ci
            JOIN designs d ON ci.design_id = d.id
            LEFT JOIN design_files df ON ci.selected_file_id = df.id
            LEFT JOIN design_file_variants dfv ON (ci.selected_file_id IS NULL AND ci.variant_id = dfv.id)
            WHERE ci.session_id = ?
          `;
          params = [sessionId];
        }
        const items = await db.query(sql, params);
        if (Array.isArray(items)) {
          return this.calculateTotals(items);
        }
      } catch (err) {
        console.warn('[Cart getCart Error]:', err.message);
      }
    }

    const key = userId ? `user_${userId}` : `sess_${sessionId}`;
    let entries = fallbackCarts.get(key);
    if (!entries) {
      entries = [];
      fallbackCarts.set(key, entries);
    }
    const items = [];
    for (const entry of entries) {
      const dId = typeof entry === 'object' ? entry.design_id : entry;
      const selFileId = typeof entry === 'object' ? (entry.selected_file_id || null) : null;
      const varId = typeof entry === 'object' ? (entry.variant_id || null) : null;
      const design = await Design.getById(dId);
      if (design) {
        const matchedFile = (selFileId && Array.isArray(design.files))
          ? design.files.find(f => Number(f.id) === Number(selFileId))
          : null;
        items.push({
          cart_item_id: dId,
          design_id: design.id,
          selected_file_id: selFileId,
          variant_id: varId,
          format_label: matchedFile ? (matchedFile.format_label || matchedFile.label || null) : null,
          file_label: matchedFile ? matchedFile.label : null,
          file_format: matchedFile ? matchedFile.file_format : null,
          file_name: matchedFile ? matchedFile.file_name : null,
          original_name: matchedFile ? matchedFile.original_name : null,
          title: design.title,
          slug: design.slug,
          price: design.price,
          sale_price: design.sale_price,
          hoop_size: design.hoop_size,
          formats: design.formats,
          primary_image: design.primary_image || '/public/images/logo.jpg'
        });
      }
    }
    return this.calculateTotals(items);
  }

  static calculateTotals(items = []) {
    const safeItems = Array.isArray(items) ? items : [];
    let subtotal = 0;
    let originalTotal = 0;
    const formattedItems = safeItems.map(item => {
      const origPrice = parseFloat(item.price || 0);
      const currentPrice = (item.sale_price !== null && item.sale_price !== undefined && item.sale_price !== '')
        ? parseFloat(item.sale_price)
        : origPrice;
      originalTotal += origPrice;
      subtotal += currentPrice;
      let chosenFormat = '';
      if (item.selected_file_id) {
        chosenFormat = Design.getFileDisplayLabel({
          format_label: item.format_label,
          label: item.file_label,
          file_format: item.file_format,
          original_name: item.original_name,
          file_name: item.file_name
        });
      } else {
        chosenFormat = (item.format_label || item.file_label || item.variant_name || '');
      }
      const cleanFormat = chosenFormat ? chosenFormat.trim() : '';
      const displayTitle = cleanFormat
        ? `${item.title} (${cleanFormat})`
        : item.title;
      return {
        ...item,
        format_label: cleanFormat || null,
        display_title: displayTitle,
        price: origPrice,
        sale_price: currentPrice < origPrice ? currentPrice : null,
        effective_price: currentPrice,
        primary_image: item.primary_image || '/public/images/logo.jpg'
      };
    });

    const itemDiscount = Math.max(0, originalTotal - subtotal);

    return {
      items: formattedItems,
      count: formattedItems.length,
      originalTotal: parseFloat(originalTotal.toFixed(2)),
      subtotal: parseFloat(subtotal.toFixed(2)),
      totalDiscount: parseFloat(itemDiscount.toFixed(2))
    };
  }

  static async addItem(userId, sessionId, designId, selectedFileId = null, variantId = null) {
    if (!designId) return false;
    const cleanSelectedFileId = selectedFileId ? parseInt(selectedFileId, 10) : null;
    const cleanVariantId = (!cleanSelectedFileId && variantId) ? parseInt(variantId, 10) : null;
    if (db.isConnected()) {
      try {
        let checkSql, checkParams;
        if (userId) {
          if (cleanSelectedFileId) {
            checkSql = 'SELECT id FROM cart_items WHERE user_id = ? AND design_id = ? AND (selected_file_id = ? OR (selected_file_id IS NULL AND variant_id = ?))';
            checkParams = [userId, designId, cleanSelectedFileId, cleanSelectedFileId];
          } else if (cleanVariantId) {
            checkSql = 'SELECT id FROM cart_items WHERE user_id = ? AND design_id = ? AND selected_file_id IS NULL AND variant_id = ?';
            checkParams = [userId, designId, cleanVariantId];
          } else {
            checkSql = 'SELECT id FROM cart_items WHERE user_id = ? AND design_id = ? AND selected_file_id IS NULL AND variant_id IS NULL';
            checkParams = [userId, designId];
          }
        } else {
          if (cleanSelectedFileId) {
            checkSql = 'SELECT id FROM cart_items WHERE session_id = ? AND design_id = ? AND (selected_file_id = ? OR (selected_file_id IS NULL AND variant_id = ?))';
            checkParams = [sessionId, designId, cleanSelectedFileId, cleanSelectedFileId];
          } else if (cleanVariantId) {
            checkSql = 'SELECT id FROM cart_items WHERE session_id = ? AND design_id = ? AND selected_file_id IS NULL AND variant_id = ?';
            checkParams = [sessionId, designId, cleanVariantId];
          } else {
            checkSql = 'SELECT id FROM cart_items WHERE session_id = ? AND design_id = ? AND selected_file_id IS NULL AND variant_id IS NULL';
            checkParams = [sessionId, designId];
          }
        }
        const existing = await db.query(checkSql, checkParams);

        if (Array.isArray(existing) && existing.length === 0) {
          const insertSql = 'INSERT INTO cart_items (user_id, session_id, design_id, selected_file_id, variant_id) VALUES (?, ?, ?, ?, ?)';
          await db.query(insertSql, [userId || null, userId ? null : sessionId, designId, cleanSelectedFileId, cleanVariantId]);
        }
        return true;
      } catch (err) {
        console.warn('[Cart addItem DB Warning]:', err.message);
      }
    }

    const key = userId ? `user_${userId}` : `sess_${sessionId}`;
    const list = fallbackCarts.get(key) || [];
    const exists = list.some(e => {
      const dId = typeof e === 'object' ? e.design_id : e;
      const fId = typeof e === 'object' ? (e.selected_file_id || e.variant_id || null) : null;
      return Number(dId) === Number(designId) && Number(fId || 0) === Number(cleanSelectedFileId || cleanVariantId || 0);
    });
    if (!exists) {
      list.push({ design_id: parseInt(designId, 10), selected_file_id: cleanSelectedFileId, variant_id: cleanVariantId });
      fallbackCarts.set(key, list);
    }
    return true;
  }

  static async removeItem(userId, sessionId, designId, selectedFileId = null) {
    const fId = selectedFileId ? parseInt(selectedFileId, 10) : null;
    if (db.isConnected()) {
      try {
        let deleteSql, deleteParams;
        if (fId) {
          deleteSql = userId
            ? 'DELETE FROM cart_items WHERE user_id = ? AND design_id = ? AND (selected_file_id = ? OR variant_id = ?)'
            : 'DELETE FROM cart_items WHERE session_id = ? AND design_id = ? AND (selected_file_id = ? OR variant_id = ?)';
          deleteParams = userId ? [userId, designId, fId, fId] : [sessionId, designId, fId, fId];
        } else {
          deleteSql = userId
            ? 'DELETE FROM cart_items WHERE user_id = ? AND design_id = ?'
            : 'DELETE FROM cart_items WHERE session_id = ? AND design_id = ?';
          deleteParams = userId ? [userId, designId] : [sessionId, designId];
        }
        await db.query(deleteSql, deleteParams);
        return true;
      } catch (err) {
        console.warn('[Cart removeItem DB Warning]:', err.message);
      }
    }

    const key = userId ? `user_${userId}` : `sess_${sessionId}`;
    let list = fallbackCarts.get(key) || [];
    list = list.filter(e => {
      const dId = typeof e === 'object' ? e.design_id : e;
      const eFileId = typeof e === 'object' ? (e.selected_file_id || e.variant_id || null) : null;
      if (Number(dId) !== Number(designId)) return true;
      if (fId) return Number(eFileId || 0) !== Number(fId);
      return false;
    });
    fallbackCarts.set(key, list);
    return true;
  }

  static async clearCart(userId, sessionId) {
    if (db.isConnected()) {
      try {
        let sql = userId ? 'DELETE FROM cart_items WHERE user_id = ?' : 'DELETE FROM cart_items WHERE session_id = ?';
        let params = userId ? [userId] : [sessionId];
        await db.query(sql, params);
        return true;
      } catch (err) {
        console.warn('[Cart clearCart DB Warning]:', err.message);
      }
    }

    const key = userId ? `user_${userId}` : `sess_${sessionId}`;
    fallbackCarts.delete(key);
    return true;
  }

  static async mergeCart(userId, sessionId) {
    if (!userId || !sessionId) return;
    if (db.isConnected()) {
      try {
        const guestItems = await db.query('SELECT design_id, selected_file_id, variant_id FROM cart_items WHERE session_id = ?', [sessionId]);
        if (Array.isArray(guestItems)) {
          for (const item of guestItems) {
            const selFileId = item.selected_file_id ? parseInt(item.selected_file_id, 10) : null;
            const varId = (!selFileId && item.variant_id) ? parseInt(item.variant_id, 10) : null;
            let userItems;
            if (selFileId) {
              userItems = await db.query('SELECT id FROM cart_items WHERE user_id = ? AND design_id = ? AND (selected_file_id = ? OR (selected_file_id IS NULL AND variant_id = ?))', [userId, item.design_id, selFileId, selFileId]);
            } else if (varId) {
              userItems = await db.query('SELECT id FROM cart_items WHERE user_id = ? AND design_id = ? AND selected_file_id IS NULL AND variant_id = ?', [userId, item.design_id, varId]);
            } else {
              userItems = await db.query('SELECT id FROM cart_items WHERE user_id = ? AND design_id = ? AND selected_file_id IS NULL AND variant_id IS NULL', [userId, item.design_id]);
            }
            if (!userItems || userItems.length === 0) {
              await db.query('INSERT INTO cart_items (user_id, session_id, design_id, selected_file_id, variant_id) VALUES (?, NULL, ?, ?, ?)', [userId, item.design_id, selFileId, varId]);
            }
          }
          await db.query('DELETE FROM cart_items WHERE session_id = ?', [sessionId]);
        }
      } catch (err) {
        console.warn('[Cart mergeCart DB Warning]:', err.message);
      }
    }

    const sessKey = `sess_${sessionId}`;
    const userKey = `user_${userId}`;
    const sessList = fallbackCarts.get(sessKey) || [];
    if (sessList.length > 0) {
      let userList = fallbackCarts.get(userKey) || [];
      for (const id of sessList) {
        if (!userList.includes(id)) userList.push(id);
      }
      fallbackCarts.set(userKey, userList);
      fallbackCarts.delete(sessKey);
    }
  }
}

module.exports = Cart;
