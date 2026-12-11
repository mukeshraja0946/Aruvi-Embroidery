const db = require('../config/db');

// Fallback store for offline database mode
const fallbackOrders = [
  {
    id: 1,
    order_number: 'AE-20261013-7606',
    user_id: 1,
    guest_email: 'customer@aruviembroidery.com',
    guest_name: 'Customer Demo',
    guest_phone: '+91 98765 43210',
    total_amount: 360.00,
    discount_amount: 213.00,
    final_amount: 147.00,
    coupon_code: null,
    status: 'pending',
    razorpay_order_id: null,
    created_at: new Date('2026-10-13T08:31:59'),
    items: [
      {
        id: 1,
        order_id: 1,
        design_id: 1,
        title: 'AED 100 Peacock Motif',
        slug: 'aed-100-peacock-motif',
        price_at_purchase: 49.00,
        mrp: 120.00,
        discount_amount: 71.00,
        hoop_size: '5x7 inch (130x180 mm)',
        dimensions: '140mm x 180mm',
        primary_image: '/public/images/logo.jpg'
      },
      {
        id: 2,
        order_id: 1,
        design_id: 2,
        title: 'AED 98 Floral Border',
        slug: 'aed-98-floral-border',
        price_at_purchase: 49.00,
        mrp: 120.00,
        discount_amount: 71.00,
        hoop_size: null,
        dimensions: null,
        primary_image: '/public/images/logo.jpg'
      },
      {
        id: 3,
        order_id: 1,
        design_id: 3,
        title: 'AED 99 Bridal Blouse',
        slug: 'aed-99-bridal-blouse',
        price_at_purchase: 49.00,
        mrp: 120.00,
        discount_amount: 71.00,
        hoop_size: '5x7 inch (130x180 mm)',
        dimensions: '140mm x 180mm',
        primary_image: '/public/images/logo.jpg'
      }
    ]
  },
  {
    id: 2,
    order_number: 'AE-20261014-8899',
    user_id: 1,
    guest_email: 'customer@aruviembroidery.com',
    guest_name: 'Customer Demo',
    guest_phone: '+91 98765 43210',
    total_amount: 120.00,
    discount_amount: 71.00,
    final_amount: 49.00,
    coupon_code: null,
    status: 'completed',
    razorpay_order_id: 'rzp_test_123',
    created_at: new Date('2026-10-14T14:15:00'),
    items: [
      {
        id: 4,
        order_id: 2,
        design_id: 1,
        title: 'Rose Floral Design',
        slug: 'rose-floral-design',
        price_at_purchase: 49.00,
        mrp: 120.00,
        discount_amount: 71.00,
        hoop_size: '5x7 inch (130x180 mm)',
        dimensions: '140mm x 180mm',
        primary_image: '/public/images/logo.jpg'
      }
    ]
  }
];

class Order {
  static async createOrder({
    userId = null,
    guestEmail = null,
    guestName = null,
    guestPhone = null,
    shippingAddress = null,
    items = [],
    totalAmount,
    discountAmount = 0,
    finalAmount,
    couponCode = null,
    razorpayOrderId = null,
    cashfreeOrderId = null,
    paymentGateway = 'razorpay',
    isTest = 0
  }) {
    const orderNumber = 'AE-' + new Date().toISOString().slice(0,10).replace(/-/g,'') + '-' + Math.floor(1000 + Math.random() * 9000);

    if (db.isConnected()) {
      let orderRes;
      try {
        orderRes = await db.query(
          `INSERT INTO orders (order_number, user_id, guest_email, guest_name, guest_phone, shipping_address, total_amount, discount_amount, final_amount, coupon_code, status, razorpay_order_id, cashfree_order_id, payment_gateway, is_test)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
          [orderNumber, userId || null, guestEmail || null, guestName || null, guestPhone || null, shippingAddress || null, totalAmount, discountAmount, finalAmount, couponCode || null, razorpayOrderId || null, cashfreeOrderId || null, paymentGateway, isTest ? 1 : 0]
        );
      } catch (insertErr) {
        orderRes = await db.query(
          `INSERT INTO orders (order_number, user_id, guest_email, guest_name, guest_phone, total_amount, discount_amount, final_amount, coupon_code, status, razorpay_order_id, cashfree_order_id, payment_gateway, is_test)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
          [orderNumber, userId || null, guestEmail || null, guestName || null, guestPhone || null, totalAmount, discountAmount, finalAmount, couponCode || null, razorpayOrderId || null, cashfreeOrderId || null, paymentGateway, isTest ? 1 : 0]
        );
      }
      const orderId = orderRes.insertId;

      for (const item of items) {
        const itemSelling = parseFloat(item.effective_price !== undefined ? item.effective_price : (item.sale_price !== undefined ? item.sale_price : (item.price || 0)));
        const itemMrp = parseFloat(item.price !== undefined ? item.price : (item.mrp !== undefined ? item.mrp : itemSelling));
        const itemDiscount = Math.max(0, itemMrp - itemSelling);

        const selectedFileId = item.selected_file_id ? parseInt(item.selected_file_id, 10) : null;
        const variantId = (!selectedFileId && item.variant_id) ? parseInt(item.variant_id, 10) : null;
        try {
          await db.query(
            'INSERT INTO order_items (order_id, design_id, price_at_purchase, mrp, discount_amount, selected_file_id, variant_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [orderId, item.design_id, itemSelling, itemMrp, itemDiscount, selectedFileId, variantId]
          );
        } catch (colErr) {
          try {
            await db.query(
              'INSERT INTO order_items (order_id, design_id, price_at_purchase, mrp, discount_amount, variant_id) VALUES (?, ?, ?, ?, ?, ?)',
              [orderId, item.design_id, itemSelling, itemMrp, itemDiscount, selectedFileId || variantId]
            );
          } catch (colErr2) {
            try {
              await db.query(
                'INSERT INTO order_items (order_id, design_id, price_at_purchase, mrp, discount_amount) VALUES (?, ?, ?, ?, ?)',
                [orderId, item.design_id, itemSelling, itemMrp, itemDiscount]
              );
            } catch (colErr3) {
              await db.query(
                'INSERT INTO order_items (order_id, design_id, price_at_purchase) VALUES (?, ?, ?)',
                [orderId, item.design_id, itemSelling]
              );
            }
          }
        }
      }

      return { orderId, orderNumber };
    }

    const orderId = fallbackOrders.length + 1;
    const newOrder = {
      id: orderId,
      order_number: orderNumber,
      user_id: userId,
      guest_email: guestEmail,
      guest_name: guestName,
      guest_phone: guestPhone,
      shipping_address: shippingAddress || null,
      total_amount: totalAmount,
      discount_amount: discountAmount,
      final_amount: finalAmount,
      coupon_code: couponCode,
      status: 'pending',
      razorpay_order_id: razorpayOrderId,
      created_at: new Date(),
      items: items.map((item, idx) => {
        const itemSelling = parseFloat(item.effective_price !== undefined ? item.effective_price : (item.sale_price !== undefined ? item.sale_price : (item.price || 0)));
        const itemMrp = parseFloat(item.price !== undefined ? item.price : (item.mrp !== undefined ? item.mrp : itemSelling));
        const itemDiscount = Math.max(0, itemMrp - itemSelling);
        return {
          id: idx + 1,
          order_id: orderId,
          design_id: item.design_id,
          title: item.title,
          slug: item.slug,
          price_at_purchase: itemSelling,
          mrp: itemMrp,
          discount_amount: itemDiscount,
          hoop_size: item.hoop_size || null,
          dimensions: item.dimensions || null,
          primary_image: item.primary_image || '/public/images/logo.jpg',
          file_name: `Design_${item.design_id}.zip`,
          file_path: `/public/uploads/designs/sample_peacock.zip`
        };
      })
    };
    fallbackOrders.push(newOrder);
    return { orderId, orderNumber };
  }

  static _enrichOrderItemLabel(item) {
    let fmtName = '';
    if (item.selected_file_id) {
      const Design = require('./Design');
      fmtName = Design.getFileDisplayLabel({
        format_label: item.format_label,
        label: item.file_label,
        file_format: item.file_format,
        original_name: item.original_name,
        file_name: item.file_name
      });
    } else {
      fmtName = (item.format_label || item.file_label || item.variant_name || '').trim();
    }
    const cleanFmt = fmtName ? fmtName.trim() : null;
    return {
      ...item,
      format_name: cleanFmt,
      format_label: cleanFmt,
      display_title: cleanFmt ? `${item.title} (${cleanFmt})` : item.title
    };
  }

  static async getById(id) {
    if (db.isConnected()) {
      const rows = await db.query('SELECT * FROM orders WHERE id = ? LIMIT 1', [id]);
      if (!rows[0]) return null;

      const order = rows[0];
      const itemsSql = `
        SELECT oi.*, df.format_label, df.label as file_label, df.file_format, df.format_group, df.original_name, df.file_name,
               dfv.variant_name, dfv.variant_group, d.title, d.slug, d.hoop_size, d.dimensions, d.formats, d.price as d_mrp, d.sale_price as d_sale_price,
               (SELECT image_url FROM design_images WHERE design_id = d.id ORDER BY is_primary DESC, id ASC LIMIT 1) as primary_image
        FROM order_items oi
        JOIN designs d ON oi.design_id = d.id
        LEFT JOIN design_files df ON oi.selected_file_id = df.id
        LEFT JOIN design_file_variants dfv ON (oi.selected_file_id IS NULL AND oi.variant_id = dfv.id)
        WHERE oi.order_id = ?
      `;
      const rawItems = await db.query(itemsSql, [order.id]);
      order.items = (rawItems || []).map(item => this._enrichOrderItemLabel(item));
      return order;
    }
    return fallbackOrders.find(o => o.id == id) || null;
  }

  static async getByOrderNumber(orderNumber) {
    if (db.isConnected()) {
      const rows = await db.query('SELECT * FROM orders WHERE order_number = ? LIMIT 1', [orderNumber]);
      if (!rows[0]) return null;
      return await this.getById(rows[0].id);
    }
    return fallbackOrders.find(o => o.order_number === orderNumber) || null;
  }

  static async getByUser(userId) {
    if (db.isConnected()) {
      const orders = await db.query('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC', [userId]);
      for (const order of orders) {
        const rawItems = await db.query(
          `SELECT oi.*, df.format_label, df.label as file_label, df.file_format, df.format_group, df.original_name, df.file_name,
                  dfv.variant_name, dfv.variant_group, d.title, d.slug,
                  (SELECT image_url FROM design_images WHERE design_id = d.id ORDER BY is_primary DESC, id ASC LIMIT 1) as primary_image
           FROM order_items oi
           JOIN designs d ON oi.design_id = d.id
           LEFT JOIN design_files df ON oi.selected_file_id = df.id
           LEFT JOIN design_file_variants dfv ON (oi.selected_file_id IS NULL AND oi.variant_id = dfv.id)
           WHERE oi.order_id = ?`,
          [order.id]
        );
        order.items = (rawItems || []).map(item => this._enrichOrderItemLabel(item));
      }
      return orders;
    }
    return fallbackOrders.filter(o => o.user_id == userId);
  }

  static async getAll({ page = 1, limit = 20, status = null, sort = 'newest', search = null, payment = null } = {}) {
    if (db.isConnected()) {
      let whereClauses = [];
      let params = [];
      if (status) {
        whereClauses.push('o.status = ?');
        params.push(status);
      }
      if (payment) {
        if (payment === 'paid') {
          whereClauses.push('(o.status = "completed" OR o.status = "paid" OR o.razorpay_payment_id IS NOT NULL OR o.cashfree_payment_id IS NOT NULL)');
        } else if (payment === 'pending') {
          whereClauses.push('o.status = "pending"');
        }
      }
      if (search && search.trim()) {
        const q = `%${search.trim()}%`;
        whereClauses.push('(o.order_number LIKE ? OR u.full_name LIKE ? OR u.email LIKE ? OR o.guest_name LIKE ? OR o.guest_email LIKE ?)');
        params.push(q, q, q, q, q);
      }
      const whereClause = whereClauses.length > 0 ? 'WHERE ' + whereClauses.join(' AND ') : '';
      const offset = (page - 1) * limit;

      let orderSql = 'ORDER BY o.created_at DESC';
      if (sort === 'oldest') orderSql = 'ORDER BY o.created_at ASC';
      else if (sort === 'amount_high') orderSql = 'ORDER BY o.final_amount DESC';

      const sql = `SELECT o.*, u.full_name as user_name, u.email as user_email,
        (SELECT d.title FROM order_items oi JOIN designs d ON oi.design_id = d.id WHERE oi.order_id = o.id LIMIT 1) as item_title,
        (SELECT di.image_url FROM order_items oi JOIN design_images di ON oi.design_id = di.design_id WHERE oi.order_id = o.id ORDER BY di.is_primary DESC, di.id ASC LIMIT 1) as item_image,
        (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) as item_count
      FROM orders o LEFT JOIN users u ON o.user_id = u.id ${whereClause} ${orderSql} LIMIT ? OFFSET ?`;
      const orders = await db.query(sql, [...params, parseInt(limit), parseInt(offset)]);

      const countRes = await db.query(`SELECT COUNT(*) as total FROM orders o LEFT JOIN users u ON o.user_id = u.id ${whereClause}`, params);
      return { orders, total: countRes[0].total };
    }
    let list = [...fallbackOrders];
    if (status) list = list.filter(o => o.status === status);
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(o => (o.order_number && o.order_number.toLowerCase().includes(q)) || (o.guest_name && o.guest_name.toLowerCase().includes(q)) || (o.guest_email && o.guest_email.toLowerCase().includes(q)));
    }
    if (sort === 'oldest') list.sort((a,b) => new Date(a.created_at) - new Date(b.created_at));
    else if (sort === 'amount_high') list.sort((a,b) => (b.final_amount || 0) - (a.final_amount || 0));
    else list.sort((a,b) => new Date(b.created_at) - new Date(a.created_at));
    return { orders: list, total: list.length };
  }

  static async getByCashfreeOrderId(cfOrderId) {
    if (db.isConnected()) {
      const rows = await db.query('SELECT * FROM orders WHERE cashfree_order_id = ? OR razorpay_order_id = ? LIMIT 1', [cfOrderId, cfOrderId]);
      if (!rows[0]) return null;
      return await this.getById(rows[0].id);
    }
    return fallbackOrders.find(o => o.cashfree_order_id === cfOrderId || o.razorpay_order_id === cfOrderId) || null;
  }

  static async updateCashfreeOrder(id, status, cashfreePaymentId = null, cashfreeOrderId = null) {
    if (db.isConnected()) {
      await db.query(
        'UPDATE orders SET status = ?, cashfree_payment_id = COALESCE(?, cashfree_payment_id), cashfree_order_id = COALESCE(?, cashfree_order_id), payment_gateway = "cashfree" WHERE id = ?',
        [status, cashfreePaymentId, cashfreeOrderId, id]
      );
      if (status === 'completed' || status === 'paid') {
        await db.query(`
          UPDATE designs d
          JOIN order_items oi ON d.id = oi.design_id
          SET d.total_sales = d.total_sales + 1
          WHERE oi.order_id = ?
        `, [id]);
      }
      return true;
    }

    const order = fallbackOrders.find(o => o.id == id);
    if (order) {
      order.status = status;
      if (cashfreePaymentId) order.cashfree_payment_id = cashfreePaymentId;
      if (cashfreeOrderId) order.cashfree_order_id = cashfreeOrderId;
      order.payment_gateway = 'cashfree';
    }
    return true;
  }

  static async updateStatus(id, status, razorpayPaymentId = null) {
    if (db.isConnected()) {
      await db.query(
        'UPDATE orders SET status = ?, razorpay_payment_id = COALESCE(?, razorpay_payment_id) WHERE id = ?',
        [status, razorpayPaymentId, id]
      );
      if (status === 'completed' || status === 'paid') {
        // Increment sales counts
        await db.query(`
          UPDATE designs d
          JOIN order_items oi ON d.id = oi.design_id
          SET d.total_sales = d.total_sales + 1
          WHERE oi.order_id = ?
        `, [id]);
      }
      return true;
    }

    const order = fallbackOrders.find(o => o.id == id);
    if (order) {
      order.status = status;
      if (razorpayPaymentId) order.razorpay_payment_id = razorpayPaymentId;
    }
    return true;
  }

  static async getPurchasedDesignsByUser(userId) {
    if (db.isConnected()) {
      const sql = `
        SELECT MIN(oi.id) as order_item_id, oi.selected_file_id, oi.variant_id,
               COALESCE(df.format_label, df.label, dfv.variant_name) as format_label,
               df.label as file_label, dfv.variant_name,
               COALESCE(df.format_group, dfv.variant_group) as format_group,
               df.original_name, df.file_name, df.file_format,
               d.id as design_id, d.title, d.slug, d.hoop_size, d.formats,
               MAX(oi.price_at_purchase) as price_at_purchase,
               MAX(o.created_at) as purchase_date,
               MAX(o.order_number) as order_number,
               COALESCE(
                 (SELECT file_path FROM design_files WHERE design_id = d.id AND is_preview = 1 ORDER BY id DESC LIMIT 1),
                 (SELECT image_url FROM design_images WHERE design_id = d.id AND is_primary = 1 ORDER BY id DESC LIMIT 1),
                 (SELECT file_path FROM design_files WHERE design_id = d.id AND file_format IN ('PNG','JPG','JPEG','WEBP') ORDER BY id DESC LIMIT 1),
                 (SELECT image_url FROM design_images WHERE design_id = d.id ORDER BY is_primary DESC, id DESC LIMIT 1)
               ) as primary_image,
               (SELECT COUNT(*) FROM design_files WHERE design_id = d.id AND is_preview = 0 AND file_kind != 'image') as file_count
        FROM orders o
        JOIN order_items oi ON o.id = oi.order_id
        JOIN designs d ON oi.design_id = d.id
        LEFT JOIN design_files df ON oi.selected_file_id = df.id
        LEFT JOIN design_file_variants dfv ON (oi.selected_file_id IS NULL AND oi.variant_id = dfv.id)
        WHERE o.user_id = ? AND (o.status = 'completed' OR LOWER(o.status) = 'paid')
        GROUP BY d.id, COALESCE(oi.selected_file_id, oi.variant_id, 0), oi.selected_file_id, oi.variant_id, df.format_label, df.label, dfv.variant_name, df.format_group, dfv.variant_group, df.original_name, df.file_name, df.file_format, d.title, d.slug, d.hoop_size, d.formats
        ORDER BY purchase_date DESC
      `;
      const rows = await db.query(sql, [userId]);
      return (rows || []).map(r => this._enrichOrderItemLabel(r));
    }
    return [
      {
        design_id: 1,
        title: 'AED 3',
        slug: 'rose-floral-design',
        hoop_size: '6x6 inch (150x150 mm)',
        formats: 'DST',
        purchase_date: new Date(),
        order_number: 'AE-20261005-5194',
        order_item_id: 1,
        primary_image: '/public/images/placeholder-preview.svg',
        file_count: 1
      }
    ];
  }

  static async getPurchasedDesignIdsByUser(userId) {
    if (!userId) return [];
    if (db.isConnected()) {
      try {
        const sql = `
          SELECT DISTINCT oi.design_id
          FROM orders o
          JOIN order_items oi ON o.id = oi.order_id
          WHERE o.user_id = ? AND (o.status = 'completed' OR LOWER(o.status) = 'paid')
        `;
        const rows = await db.query(sql, [userId]);
        return rows ? rows.map(r => r.design_id) : [];
      } catch (err) {
        console.error('getPurchasedDesignIdsByUser error:', err.message);
      }
    }
    const userOrders = fallbackOrders.filter(o => o.user_id == userId && (o.status === 'completed' || o.status === 'paid'));
    const ids = [];
    userOrders.forEach(o => {
      if (o.items) o.items.forEach(i => ids.push(i.design_id));
    });
    return [...new Set(ids)];
  }

  static async hasUserPurchasedDesign(userId, designId) {
    if (!userId || !designId) return false;
    if (db.isConnected()) {
      try {
        const sql = `
          SELECT 1 FROM orders o
          JOIN order_items oi ON o.id = oi.order_id
          WHERE o.user_id = ? AND oi.design_id = ? AND (o.status = 'completed' OR LOWER(o.status) = 'paid')
          LIMIT 1
        `;
        const rows = await db.query(sql, [userId, designId]);
        return !!(rows && rows.length > 0);
      } catch (err) {
        console.error('hasUserPurchasedDesign error:', err.message);
      }
    }
    const userOrders = fallbackOrders.filter(o => o.user_id == userId && (o.status === 'completed' || o.status === 'paid'));
    return userOrders.some(o => o.items && o.items.some(i => i.design_id == designId));
  }

  static async hasUserPurchasedWholeDesign(userId, designId) {
    if (!userId || !designId) return false;
    if (db.isConnected()) {
      try {
        const sql = `
          SELECT 1 FROM orders o
          JOIN order_items oi ON o.id = oi.order_id
          WHERE o.user_id = ? AND oi.design_id = ?
            AND oi.selected_file_id IS NULL AND oi.variant_id IS NULL
            AND (o.status = 'completed' OR LOWER(o.status) = 'paid')
          LIMIT 1
        `;
        const rows = await db.query(sql, [userId, designId]);
        return !!(rows && rows.length > 0);
      } catch (err) {
        console.error('hasUserPurchasedWholeDesign error:', err.message);
      }
    }
    return false;
  }

  static async hasUserPurchasedFile(userId, designId, fileId) {
    if (!userId || !designId) return false;
    if (!fileId) {
      return this.hasUserPurchasedDesign(userId, designId);
    }
    const numericFileId = parseInt(fileId, 10);
    if (isNaN(numericFileId) || numericFileId <= 0) return false;
    if (db.isConnected()) {
      try {
        const sql = `
          SELECT 1 FROM orders o
          JOIN order_items oi ON o.id = oi.order_id
          WHERE o.user_id = ? AND oi.design_id = ?
            AND (oi.selected_file_id = ? OR (oi.selected_file_id IS NULL AND oi.variant_id = ?) OR (oi.selected_file_id IS NULL AND oi.variant_id IS NULL))
            AND (o.status = 'completed' OR LOWER(o.status) = 'paid')
          LIMIT 1
        `;
        const rows = await db.query(sql, [userId, designId, numericFileId, numericFileId]);
        return !!(rows && rows.length > 0);
      } catch (err) {
        console.error('hasUserPurchasedFile error:', err.message);
      }
    }
    return false;
  }

  static async getPurchasedFileIdsByUser(userId, designId) {
    if (!userId || !designId) return [];
    if (db.isConnected()) {
      try {
        const sql = `
          SELECT DISTINCT COALESCE(oi.selected_file_id, oi.variant_id) as file_id
          FROM orders o
          JOIN order_items oi ON o.id = oi.order_id
          WHERE o.user_id = ? AND oi.design_id = ? AND (oi.selected_file_id IS NOT NULL OR oi.variant_id IS NOT NULL)
            AND (o.status = 'completed' OR LOWER(o.status) = 'paid')
        `;
        const rows = await db.query(sql, [userId, designId]);
        return Array.isArray(rows)
          ? [...new Set(rows.map(r => Number(r.file_id)).filter(n => !isNaN(n) && n > 0))]
          : [];
      } catch (err) {
        console.error('getPurchasedFileIdsByUser error:', err.message);
        return [];
      }
    }
    return [];
  }

  static async hasUserPurchasedVariant(userId, designId, variantId) {
    return this.hasUserPurchasedFile(userId, designId, variantId);
  }

  static async getPurchasedVariantIdsByUser(userId, designId) {
    return this.getPurchasedFileIdsByUser(userId, designId);
  }

  static async getStats() {
    if (db.isConnected()) {
      try {
        const totalSalesRes = await db.query("SELECT COALESCE(SUM(final_amount), 0) as total FROM orders WHERE status = 'completed'");
        const totalOrdersRes = await db.query("SELECT COUNT(*) as total FROM orders");
        const pendingOrdersRes = await db.query("SELECT COUNT(*) as total FROM orders WHERE status = 'pending'");
        const recentOrders = await db.query("SELECT o.*, COALESCE(u.full_name, o.guest_name) as customer_name FROM orders o LEFT JOIN users u ON o.user_id = u.id ORDER BY o.created_at DESC LIMIT 5");

        if (totalSalesRes && totalOrdersRes && pendingOrdersRes && recentOrders) {
          return {
            totalSales: (totalSalesRes[0] && totalSalesRes[0].total !== undefined) ? totalSalesRes[0].total : 0,
            totalOrders: (totalOrdersRes[0] && totalOrdersRes[0].total !== undefined) ? totalOrdersRes[0].total : 0,
            pendingOrders: (pendingOrdersRes[0] && pendingOrdersRes[0].total !== undefined) ? pendingOrdersRes[0].total : 0,
            recentOrders
          };
        }
      } catch (err) {
        console.error('Order.getStats DB error:', err.message);
      }
    }

    return {
      totalSales: 18450.00,
      totalOrders: 28,
      pendingOrders: 2,
      recentOrders: fallbackOrders
    };
  }

  static async delete(id) {
    if (db.isConnected()) {
      await db.query('DELETE FROM orders WHERE id = ?', [id]);
      return true;
    }
    const idx = fallbackOrders.findIndex(o => o.id == id);
    if (idx !== -1) fallbackOrders.splice(idx, 1);
    return true;
  }
}

module.exports = Order;
