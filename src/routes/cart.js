import crypto from 'node:crypto';
import { Router } from 'express';
import {
  HttpError,
  addError,
  isFiniteNumber,
  isIntegerValue,
  isUuid,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const QTY_RE = /^\d+(\.\d{1,2})?$/;

export function createCartRouter(db) {
  const router = Router();

  async function getCart(req) {
    let sessionId = req.header('X-Cart-Session');
    if (!sessionId) {
      sessionId = crypto.randomUUID();
    } else if (!isUuid(sessionId)) {
      throw new HttpError(422, { message: 'ID sesi keranjang tidak valid.' });
    }

    const found = await db.query(
      `SELECT * FROM keranjang
       WHERE session_id = $1
       ORDER BY id_keranjang ASC
       LIMIT 1`,
      [sessionId]
    );
    if (found.rows[0]) return found.rows[0];

    const created = await db.query(
      'INSERT INTO keranjang (session_id) VALUES ($1) RETURNING *',
      [sessionId]
    );
    return created.rows[0];
  }

  async function getSourceProduct(product) {
    if (product.varian === 'SEGAR') return product;
    if (product.varian === 'MARINASI' && product.id_produk_sumber) {
      const res = await db.query(
        'SELECT * FROM produk WHERE id_produk = $1 LIMIT 1',
        [product.id_produk_sumber]
      );
      const source = res.rows[0];
      if (!source || source.varian !== 'SEGAR') return null;
      return source;
    }
    return null;
  }

  async function isAvailable(product) {
    if (product.status !== 'AKTIF') return false;
    const source = await getSourceProduct(product);
    return Boolean(
      source && source.status === 'AKTIF' && Number(source.stok_kg) > 0
    );
  }

  function getSourceProductId(product) {
    return product.varian === 'MARINASI'
      ? Number(product.id_produk_sumber)
      : Number(product.id_produk);
  }

  async function getCartItems(cartId) {
    const { rows } = await db.query(
      `SELECT ik.id_item, ik.id_keranjang, ik.id_produk, ik.jumlah_kg,
              p.nama, p.kategori, p.varian, p.harga_per_kg, p.stok_kg,
              p.foto_url, p.deskripsi, p.status, p.lama_po_hari, p.id_produk_sumber
       FROM item_keranjang ik
       JOIN produk p ON p.id_produk = ik.id_produk
       WHERE ik.id_keranjang = $1
       ORDER BY ik.id_item ASC`,
      [cartId]
    );
    return rows;
  }

  async function getCombinedQuantity(cartId, sourceProductId, excludeItemId = null) {
    const items = await getCartItems(cartId);
    let sum = 0;
    for (const item of items) {
      if (excludeItemId && Number(item.id_item) === Number(excludeItemId)) {
        continue;
      }
      if (getSourceProductId(item) === Number(sourceProductId)) {
        sum += Number(item.jumlah_kg);
      }
    }
    return sum;
  }

  async function getCartResponseData(cart) {
    const rows = await getCartItems(cart.id_keranjang);
    let subtotal = 0;
    const data = [];

    for (const item of rows) {
      const harga = Number(item.harga_per_kg);
      const jumlah = Number(item.jumlah_kg);
      subtotal += harga * jumlah;

      const sourceProduct = await getSourceProduct(item);
      const stokTersedia =
        sourceProduct && sourceProduct.status === 'AKTIF'
          ? Number(sourceProduct.stok_kg)
          : 0;

      data.push({
        id_item: item.id_item,
        id_produk: item.id_produk,
        jumlah_kg: item.jumlah_kg,
        product: {
          id_produk: item.id_produk,
          nama: item.nama,
          kategori: item.kategori,
          varian: item.varian,
          harga_per_kg: item.harga_per_kg,
          stok_tersedia: stokTersedia,
          foto_url: item.foto_url,
          deskripsi: item.deskripsi,
          lama_po_hari: item.lama_po_hari,
          availability: (await isAvailable(item)) ? 'tersedia' : 'habis',
        },
      });
    }

    return { data, subtotal };
  }

  function validateQuantity(raw, errors) {
    const val = normalizeInput(raw);
    if (!isFiniteNumber(val) || Number(val) < 0.01 || !QTY_RE.test(String(val))) {
      addError(
        errors,
        'jumlah_kg',
        'Jumlah kg harus angka minimal 0.01 (maks 2 angka desimal).'
      );
      return null;
    }
    return Number(val);
  }

  // GET /api/cart
  router.get('/cart', async (req, res) => {
    const cart = await getCart(req);
    const cartData = await getCartResponseData(cart);

    return res.json({
      success: true,
      message: 'Data keranjang berhasil diambil.',
      cart_session_id: cart.session_id,
      data: cartData.data,
      subtotal: cartData.subtotal,
    });
  });

  // POST /api/cart
  router.post('/cart', async (req, res) => {
    const body = req.body || {};
    const errors = {};
    const idProduk = normalizeInput(body.id_produk);
    if (!isIntegerValue(idProduk)) {
      addError(errors, 'id_produk', 'ID produk wajib berupa bilangan bulat.');
    }
    const quantity = validateQuantity(body.jumlah_kg, errors);
    throwIfErrors(errors);

    const productRes = await db.query(
      'SELECT * FROM produk WHERE id_produk = $1 LIMIT 1',
      [Number(idProduk)]
    );
    const product = productRes.rows[0];
    if (!product) {
      addError(errors, 'id_produk', 'Produk tidak ditemukan.');
      throwIfErrors(errors);
    }

    const cart = await getCart(req);

    if (!(await isAvailable(product))) {
      return res.status(422).json({
        success: false,
        message: 'Produk tidak tersedia atau stok produk sumber habis.',
      });
    }

    const sourceProduct = await getSourceProduct(product);
    const combinedQuantity = await getCombinedQuantity(
      cart.id_keranjang,
      sourceProduct.id_produk
    );

    if (combinedQuantity + quantity > Number(sourceProduct.stok_kg)) {
      return res.status(422).json({
        success: false,
        message:
          'Jumlah gabungan produk melebihi stok yang tersedia. Stok saat ini: ' +
          `${sourceProduct.stok_kg} kg.`,
      });
    }

    const existingItem = await db.query(
      `SELECT * FROM item_keranjang
       WHERE id_keranjang = $1 AND id_produk = $2
       LIMIT 1`,
      [cart.id_keranjang, product.id_produk]
    );

    if (existingItem.rows[0]) {
      const nextQty = Number(existingItem.rows[0].jumlah_kg) + quantity;
      await db.query(
        `UPDATE item_keranjang
         SET jumlah_kg = $1, diperbarui_pada = NOW()
         WHERE id_item = $2`,
        [nextQty, existingItem.rows[0].id_item]
      );
    } else {
      await db.query(
        `INSERT INTO item_keranjang (id_keranjang, id_produk, jumlah_kg)
         VALUES ($1, $2, $3)`,
        [cart.id_keranjang, product.id_produk, quantity]
      );
    }

    const cartData = await getCartResponseData(cart);

    return res.json({
      success: true,
      message: 'Produk berhasil ditambahkan ke keranjang.',
      cart_session_id: cart.session_id,
      data: cartData.data,
      subtotal: cartData.subtotal,
    });
  });

  // PUT /api/cart/:cartItem
  router.put('/cart/:cartItem', async (req, res) => {
    const errors = {};
    const quantity = validateQuantity((req.body || {}).jumlah_kg, errors);
    throwIfErrors(errors);

    const cart = await getCart(req);
    const itemId = Number(req.params.cartItem);
    if (!Number.isInteger(itemId)) {
      return res.status(404).json({ message: 'Item keranjang tidak ditemukan.' });
    }

    const itemRes = await db.query(
      `SELECT ik.id_item, ik.id_keranjang, ik.id_produk, ik.jumlah_kg,
              p.nama, p.kategori, p.varian, p.harga_per_kg, p.stok_kg,
              p.foto_url, p.deskripsi, p.status, p.lama_po_hari, p.id_produk_sumber
       FROM item_keranjang ik
       JOIN produk p ON p.id_produk = ik.id_produk
       WHERE ik.id_keranjang = $1 AND ik.id_item = $2
       LIMIT 1`,
      [cart.id_keranjang, itemId]
    );
    const item = itemRes.rows[0];
    if (!item) {
      return res.status(404).json({ message: 'Item keranjang tidak ditemukan.' });
    }

    if (!(await isAvailable(item))) {
      return res.status(422).json({
        success: false,
        message: 'Produk tidak tersedia atau stok produk sumber habis.',
      });
    }

    const sourceProduct = await getSourceProduct(item);
    const otherQuantity = await getCombinedQuantity(
      cart.id_keranjang,
      sourceProduct.id_produk,
      item.id_item
    );

    if (otherQuantity + quantity > Number(sourceProduct.stok_kg)) {
      return res.status(422).json({
        success: false,
        message:
          'Jumlah gabungan produk melebihi stok yang tersedia. Stok saat ini: ' +
          `${sourceProduct.stok_kg} kg.`,
      });
    }

    await db.query(
      `UPDATE item_keranjang
       SET jumlah_kg = $1, diperbarui_pada = NOW()
       WHERE id_item = $2`,
      [quantity, item.id_item]
    );

    const cartData = await getCartResponseData(cart);

    return res.json({
      success: true,
      message: 'Jumlah produk berhasil diperbarui.',
      cart_session_id: cart.session_id,
      data: cartData.data,
      subtotal: cartData.subtotal,
    });
  });

  // DELETE /api/cart/:cartItem
  router.delete('/cart/:cartItem', async (req, res) => {
    const cart = await getCart(req);
    const itemId = Number(req.params.cartItem);
    if (!Number.isInteger(itemId)) {
      return res.status(404).json({ message: 'Item keranjang tidak ditemukan.' });
    }

    const deleted = await db.query(
      `DELETE FROM item_keranjang
       WHERE id_keranjang = $1 AND id_item = $2
       RETURNING id_item`,
      [cart.id_keranjang, itemId]
    );
    if (!deleted.rows[0]) {
      return res.status(404).json({ message: 'Item keranjang tidak ditemukan.' });
    }

    const cartData = await getCartResponseData(cart);

    return res.json({
      success: true,
      message: 'Produk berhasil dihapus dari keranjang.',
      cart_session_id: cart.session_id,
      data: cartData.data,
      subtotal: cartData.subtotal,
    });
  });

  return router;
}
