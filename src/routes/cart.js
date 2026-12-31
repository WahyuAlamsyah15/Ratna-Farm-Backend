import crypto from 'node:crypto';
import { Router } from 'express';
import {
  effectiveStockKg,
  fromCentiKg,
  getSourceProductId,
  isProductAvailable,
  toCentiKg,
} from '../domain/stock.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import {
  HttpError,
  addError,
  isBlank,
  isFiniteNumber,
  isPgInt4,
  isUuid,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const QTY_RE = /^\d+(\.\d{1,2})?$/;
const MAX_QTY_CENTI = 1_000_000; // 10.000 kg

const CART_ITEMS_SELECT = `
  SELECT ik.id_item, ik.id_keranjang, ik.id_produk, ik.id_paket, ik.jumlah_kg,
         p.slug, p.nama, p.kategori, p.varian, p.harga_per_kg, p.stok_kg,
         p.foto_url, p.deskripsi, p.status, p.lama_po_hari, p.id_produk_sumber,
         s.varian AS sumber_varian,
         s.status AS sumber_status,
         s.stok_kg AS sumber_stok_kg,
         pk.jenis AS paket_jenis,
         pk.berat_kg AS paket_berat_kg,
         pk.harga_paket AS paket_harga
  FROM item_keranjang ik
  JOIN produk p ON p.id_produk = ik.id_produk
  LEFT JOIN produk s ON s.id_produk = p.id_produk_sumber
  LEFT JOIN paket_harga pk ON pk.id_paket = ik.id_paket
`;

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function createCartRouter(db, optionalCustomer, options = {}) {
  const router = Router();
  const { ipGuard = null } = options;
  const cartLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 40,
    onLimit: (req) =>
      ipGuard?.recordAnomaly(req, 'Rate limit keranjang terlampaui'),
  });
  const withOptCustomer = optionalCustomer || ((_req, _res, next) => next());

  function readSessionHeader(req, { generateIfMissing = false } = {}) {
    const header = req.header('X-Cart-Session');
    if (!header) {
      return generateIfMissing ? crypto.randomUUID() : null;
    }
    if (!isUuid(header)) {
      throw new HttpError(422, { message: 'ID sesi keranjang tidak valid.' });
    }
    return header;
  }

  async function findCart(client, sessionId) {
    if (!sessionId) return null;
    const found = await client.query(
      'SELECT * FROM keranjang WHERE session_id = $1 LIMIT 1',
      [sessionId]
    );
    return found.rows[0] || null;
  }

  async function getOrCreateCartLocked(client, sessionId, customerId = null) {
    await client.query(
      `INSERT INTO keranjang (session_id, id_pelanggan)
       VALUES ($1, $2)
       ON CONFLICT (session_id) DO NOTHING`,
      [sessionId, customerId]
    );
    const res = await client.query(
      'SELECT * FROM keranjang WHERE session_id = $1 FOR UPDATE',
      [sessionId]
    );
    const cart = res.rows[0];
    if (cart && customerId && !cart.id_pelanggan) {
      await client.query(
        'UPDATE keranjang SET id_pelanggan = $1, diperbarui_pada = NOW() WHERE id_keranjang = $2',
        [customerId, cart.id_keranjang]
      );
      cart.id_pelanggan = customerId;
    }
    return cart;
  }

  async function getCartItems(client, cartId) {
    const { rows } = await client.query(
      `${CART_ITEMS_SELECT}
       WHERE ik.id_keranjang = $1
       ORDER BY ik.id_item ASC`,
      [cartId]
    );
    return rows;
  }

  function combinedCentiKg(items, sourceProductId, excludeItemId = null) {
    let total = 0;
    for (const item of items) {
      if (excludeItemId && Number(item.id_item) === Number(excludeItemId)) {
        continue;
      }
      if (getSourceProductId(item) === Number(sourceProductId)) {
        total += toCentiKg(item.jumlah_kg);
      }
    }
    return total;
  }

  function buildCartResponse(rows) {
    let subtotal = 0;
    const data = rows.map((item) => {
      const hasPkg = item.id_paket != null && item.paket_harga != null && Number(item.paket_berat_kg) > 0;
      const unitPrice = hasPkg
        ? round2(Number(item.paket_harga) / Number(item.paket_berat_kg))
        : Number(item.harga_per_kg);
      const lineTotal = hasPkg
        ? round2((Number(item.paket_harga) * toCentiKg(item.jumlah_kg)) / toCentiKg(item.paket_berat_kg))
        : round2(Number(item.harga_per_kg) * Number(item.jumlah_kg));
      subtotal = round2(subtotal + lineTotal);

      return {
        id_item: item.id_item,
        id_produk: item.id_produk,
        id_paket: item.id_paket ?? null,
        jumlah_kg: Number(item.jumlah_kg),
        harga_satuan: unitPrice,
        subtotal: lineTotal,
        paket: hasPkg
          ? {
              id_paket: Number(item.id_paket),
              jenis: item.paket_jenis,
              berat_kg: Number(item.paket_berat_kg),
              harga_paket: Number(item.paket_harga),
            }
          : null,
        product: {
          id_produk: item.id_produk,
          slug: item.slug,
          nama: item.nama,
          kategori: item.kategori,
          varian: item.varian,
          harga_per_kg: Number(item.harga_per_kg),
          stok_tersedia_kg: effectiveStockKg(item),
          stok_tersedia: effectiveStockKg(item),
          foto_url: item.foto_url,
          deskripsi: item.deskripsi,
          lama_po_hari: item.lama_po_hari,
          availability: isProductAvailable(item) ? 'tersedia' : 'habis',
        },
      };
    });

    return { data, subtotal };
  }

  // Sesuai Activity Tab 1: minimal 1 kg, kelipatan 0,5 kg
  function validateQuantity(raw, errors) {
    const val = normalizeInput(raw);
    if (!isFiniteNumber(val) || !QTY_RE.test(String(val))) {
      addError(errors, 'jumlah_kg', 'Jumlah kg harus angka minimal 1 kg (kelipatan 0,5 kg).');
      return null;
    }
    const centi = toCentiKg(val);
    if (centi < 100 || centi > MAX_QTY_CENTI || centi % 50 !== 0) {
      addError(
        errors,
        'jumlah_kg',
        'Jumlah kg harus antara 1 dan 10.000 kg dengan kelipatan 0,5 kg.'
      );
      return null;
    }
    return fromCentiKg(centi);
  }

  // GET /api/cart (tidak membuat baris kosong di DB bila belum ada sesi)
  router.get('/cart', async (req, res) => {
    const sessionId = readSessionHeader(req, { generateIfMissing: true });
    const cart = await findCart(db, sessionId);
    const rows = cart ? await getCartItems(db, cart.id_keranjang) : [];
    const cartData = buildCartResponse(rows);

    return res.json({
      success: true,
      message: 'Data keranjang berhasil diambil.',
      cart_session_id: sessionId,
      data: cartData.data,
      subtotal: cartData.subtotal,
    });
  });

  // POST /api/cart (atomik dalam transaksi agar klik ganda tidak bentrok)
  router.post('/cart', cartLimiter, withOptCustomer, async (req, res) => {
    const body = req.body || {};
    const errors = {};
    const idProduk = normalizeInput(body.id_produk);
    const slug = normalizeInput(body.slug);
    const idPaket = normalizeInput(body.id_paket);

    if (isBlank(idProduk) && isBlank(slug)) {
      addError(errors, 'id_produk', 'ID produk atau slug wajib diisi.');
    } else if (!isBlank(idProduk) && !isPgInt4(idProduk)) {
      addError(errors, 'id_produk', 'ID produk wajib berupa bilangan bulat valid.');
    }
    if (!isBlank(idPaket) && !isPgInt4(idPaket)) {
      addError(errors, 'id_paket', 'ID paket harus bilangan bulat valid.');
    }
    const quantity = validateQuantity(body.jumlah_kg, errors);
    throwIfErrors(errors);

    const sessionId = readSessionHeader(req, { generateIfMissing: true });
    const customerId = req.customer?.id_pelanggan ?? null;

    const { rows, cartSessionId } = await db.withTransaction(async (client) => {
      const byId = !isBlank(idProduk);
      const prodRes = await client.query(
        `SELECT p.*, s.varian AS sumber_varian, s.status AS sumber_status,
                s.stok_kg AS sumber_stok_kg
         FROM produk p
         LEFT JOIN produk s ON s.id_produk = p.id_produk_sumber
         WHERE ${byId ? 'p.id_produk' : 'p.slug'} = $1
         LIMIT 1`,
        [byId ? Number(idProduk) : slug]
      );
      const product = prodRes.rows[0];
      if (!product) {
        addError(errors, 'id_produk', 'Produk tidak ditemukan.');
        throwIfErrors(errors);
      }

      if (!isProductAvailable(product)) {
        throw new HttpError(422, {
          success: false,
          message: 'Produk tidak tersedia atau stok produk sumber habis.',
        });
      }

      let selectedPaket = null;
      if (!isBlank(idPaket)) {
        const pkgRes = await client.query(
          'SELECT id_paket, id_produk, berat_kg FROM paket_harga WHERE id_paket = $1 LIMIT 1',
          [Number(idPaket)]
        );
        const pkg = pkgRes.rows[0];
        if (!pkg || Number(pkg.id_produk) !== Number(product.id_produk)) {
          throw new HttpError(422, {
            success: false,
            message: 'Paket harga tidak valid untuk produk ini.',
          });
        }
        selectedPaket = pkg;
      }
      const paketIdFinal = selectedPaket ? Number(selectedPaket.id_paket) : null;

      const cart = await getOrCreateCartLocked(client, sessionId, customerId);
      const items = await getCartItems(client, cart.id_keranjang);
      const sourceProductId = getSourceProductId(product);
      const availKg = effectiveStockKg(product);

      const usedCenti = combinedCentiKg(items, sourceProductId);
      const addCenti = toCentiKg(quantity);
      if (usedCenti + addCenti > toCentiKg(availKg)) {
        throw new HttpError(422, {
          success: false,
          message:
            'Jumlah gabungan produk melebihi stok yang tersedia. Stok saat ini: ' +
            `${availKg} kg.`,
          data: {
            sisa_kg: availKg,
            diminta_kg: fromCentiKg(usedCenti + addCenti),
          },
        });
      }

      const existing = items.find(
        (i) =>
          Number(i.id_produk) === Number(product.id_produk) &&
          (i.id_paket == null ? null : Number(i.id_paket)) === paketIdFinal
      );

      const finalLineCenti = existing
        ? toCentiKg(existing.jumlah_kg) + addCenti
        : addCenti;
      if (selectedPaket && finalLineCenti < toCentiKg(selectedPaket.berat_kg)) {
        throw new HttpError(422, {
          success: false,
          message: `Jumlah minimal untuk paket ini adalah ${Number(selectedPaket.berat_kg)} kg.`,
        });
      }

      if (existing) {
        const nextKg = fromCentiKg(finalLineCenti);
        await client.query(
          `UPDATE item_keranjang
           SET jumlah_kg = $1, diperbarui_pada = NOW()
           WHERE id_item = $2`,
          [nextKg, existing.id_item]
        );
      } else {
        await client.query(
          `INSERT INTO item_keranjang (id_keranjang, id_produk, id_paket, jumlah_kg)
           VALUES ($1, $2, $3, $4)`,
          [cart.id_keranjang, product.id_produk, paketIdFinal, fromCentiKg(addCenti)]
        );
      }

      return {
        rows: await getCartItems(client, cart.id_keranjang),
        cartSessionId: cart.session_id,
      };
    });

    const cartData = buildCartResponse(rows);
    return res.json({
      success: true,
      message: 'Produk berhasil ditambahkan ke keranjang.',
      cart_session_id: cartSessionId,
      data: cartData.data,
      subtotal: cartData.subtotal,
    });
  });

  // PUT /api/cart/:cartItem (bisa ubah jumlah_kg maupun id_paket secara atomik)
  router.put('/cart/:cartItem', cartLimiter, async (req, res) => {
    const body = req.body || {};
    const errors = {};
    const quantity = validateQuantity(body.jumlah_kg, errors);
    const hasPaket = Object.prototype.hasOwnProperty.call(body, 'id_paket');
    const rawPaket = hasPaket ? normalizeInput(body.id_paket) : undefined;
    if (hasPaket && !isBlank(rawPaket) && !isPgInt4(rawPaket)) {
      addError(errors, 'id_paket', 'ID paket harus bilangan bulat valid.');
    }
    throwIfErrors(errors);

    if (!isPgInt4(req.params.cartItem)) {
      return res.status(404).json({ message: 'Item keranjang tidak ditemukan.' });
    }
    const itemId = Number(req.params.cartItem);
    const sessionId = readSessionHeader(req);
    const cart = await findCart(db, sessionId);
    if (!cart) {
      return res.status(404).json({ message: 'Item keranjang tidak ditemukan.' });
    }

    const updatedRows = await db.withTransaction(async (client) => {
      const items = await getCartItems(client, cart.id_keranjang);
      const item = items.find((i) => Number(i.id_item) === itemId);
      if (!item) {
        throw new HttpError(404, { message: 'Item keranjang tidak ditemukan.' });
      }

      if (!isProductAvailable(item)) {
        throw new HttpError(422, {
          success: false,
          message: 'Produk tidak tersedia atau stok produk sumber habis.',
        });
      }

      let nextPaketId = item.id_paket == null ? null : Number(item.id_paket);
      let nextPaketBeratKg = item.paket_berat_kg != null ? Number(item.paket_berat_kg) : null;
      if (hasPaket) {
        if (isBlank(rawPaket)) {
          nextPaketId = null;
          nextPaketBeratKg = null;
        } else {
          const pkgRes = await client.query(
            'SELECT id_paket, id_produk, berat_kg FROM paket_harga WHERE id_paket = $1 LIMIT 1',
            [Number(rawPaket)]
          );
          const pkg = pkgRes.rows[0];
          if (!pkg || Number(pkg.id_produk) !== Number(item.id_produk)) {
            throw new HttpError(422, {
              success: false,
              message: 'Paket harga tidak valid untuk produk ini.',
            });
          }
          nextPaketId = Number(pkg.id_paket);
          nextPaketBeratKg = Number(pkg.berat_kg);
        }
      }

      const duplicate = items.find(
        (i) =>
          Number(i.id_item) !== itemId &&
          Number(i.id_produk) === Number(item.id_produk) &&
          (i.id_paket == null ? null : Number(i.id_paket)) === nextPaketId
      );

      const availKg = effectiveStockKg(item);
      const otherCenti = combinedCentiKg(items, getSourceProductId(item), item.id_item);
      const nextCenti = toCentiKg(quantity);

      if (otherCenti + nextCenti > toCentiKg(availKg)) {
        throw new HttpError(422, {
          success: false,
          message:
            'Jumlah gabungan produk melebihi stok yang tersedia. Stok saat ini: ' +
            `${availKg} kg.`,
          data: {
            sisa_kg: availKg,
            diminta_kg: fromCentiKg(otherCenti + nextCenti),
          },
        });
      }

      const effectiveLineCenti = duplicate
        ? toCentiKg(duplicate.jumlah_kg) + nextCenti
        : nextCenti;
      if (nextPaketId != null && nextPaketBeratKg != null && effectiveLineCenti < toCentiKg(nextPaketBeratKg)) {
        throw new HttpError(422, {
          success: false,
          message: `Jumlah minimal untuk paket ini adalah ${nextPaketBeratKg} kg.`,
        });
      }

      if (duplicate) {
        const mergedKg = fromCentiKg(toCentiKg(duplicate.jumlah_kg) + nextCenti);
        await client.query(
          `UPDATE item_keranjang
           SET jumlah_kg = $1, diperbarui_pada = NOW()
           WHERE id_item = $2`,
          [mergedKg, duplicate.id_item]
        );
        await client.query('DELETE FROM item_keranjang WHERE id_item = $1', [item.id_item]);
      } else {
        await client.query(
          `UPDATE item_keranjang
           SET jumlah_kg = $1, id_paket = $2, diperbarui_pada = NOW()
           WHERE id_item = $3`,
          [fromCentiKg(nextCenti), nextPaketId, item.id_item]
        );
      }

      return getCartItems(client, cart.id_keranjang);
    });

    const cartData = buildCartResponse(updatedRows);

    return res.json({
      success: true,
      message: 'Item keranjang berhasil diperbarui.',
      cart_session_id: cart.session_id,
      data: cartData.data,
      subtotal: cartData.subtotal,
    });
  });

  // DELETE /api/cart/:cartItem
  router.delete('/cart/:cartItem', cartLimiter, async (req, res) => {
    if (!isPgInt4(req.params.cartItem)) {
      return res.status(404).json({ message: 'Item keranjang tidak ditemukan.' });
    }
    const itemId = Number(req.params.cartItem);
    const sessionId = readSessionHeader(req);
    const cart = await findCart(db, sessionId);
    if (!cart) {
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

    const updatedRows = await getCartItems(db, cart.id_keranjang);
    const cartData = buildCartResponse(updatedRows);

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
