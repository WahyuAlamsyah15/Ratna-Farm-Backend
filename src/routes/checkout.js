import crypto from 'node:crypto';
import { Router } from 'express';
import {
  ValidationError,
  addError,
  isBlank,
  isFiniteNumber,
  isUuid,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const RECEIVE_METHODS = new Set(['DIANTAR', 'AMBIL_SENDIRI']);
const PAY_METHODS = new Set(['QRIS', 'TRANSFER', 'TUNAI']);
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomCode(len) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += ALNUM[bytes[i] % ALNUM.length];
  }
  return out;
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function createCheckoutRouter(db) {
  const router = Router();

  // POST /api/checkout
  router.post('/checkout', async (req, res) => {
    const body = req.body || {};
    const namaPenerima = normalizeInput(body.nama_penerima);
    const noKontak = normalizeInput(body.no_kontak);
    const metodeTerima = normalizeInput(body.metode_terima);
    const alamatLengkap = normalizeInput(body.alamat_lengkap);
    const kotaKabupaten = normalizeInput(body.kota_kabupaten);
    const kodePos = normalizeInput(body.kode_pos);
    const latitude = normalizeInput(body.latitude);
    const longitude = normalizeInput(body.longitude);
    const catatan = normalizeInput(body.catatan);
    const metode = normalizeInput(body.metode);

    const errors = {};
    if (
      isBlank(namaPenerima) ||
      typeof namaPenerima !== 'string' ||
      namaPenerima.length > 100
    ) {
      addError(errors, 'nama_penerima', 'Nama penerima wajib diisi (maks 100 karakter).');
    }
    if (
      isBlank(noKontak) ||
      typeof noKontak !== 'string' ||
      noKontak.length > 20
    ) {
      addError(errors, 'no_kontak', 'Nomor kontak wajib diisi (maks 20 karakter).');
    }
    if (!RECEIVE_METHODS.has(metodeTerima)) {
      addError(errors, 'metode_terima', 'Metode terima harus DIANTAR atau AMBIL_SENDIRI.');
    }

    const isDelivery = metodeTerima === 'DIANTAR';
    if (isDelivery && (isBlank(alamatLengkap) || typeof alamatLengkap !== 'string')) {
      addError(errors, 'alamat_lengkap', 'Alamat lengkap wajib diisi jika diantar.');
    }
    if (
      isDelivery &&
      (isBlank(kotaKabupaten) ||
        typeof kotaKabupaten !== 'string' ||
        kotaKabupaten.length > 100)
    ) {
      addError(errors, 'kota_kabupaten', 'Kota/kabupaten wajib diisi jika diantar.');
    } else if (
      !isBlank(kotaKabupaten) &&
      (typeof kotaKabupaten !== 'string' || kotaKabupaten.length > 100)
    ) {
      addError(errors, 'kota_kabupaten', 'Kota/kabupaten maksimal 100 karakter.');
    }
    if (
      isDelivery &&
      (isBlank(kodePos) || typeof kodePos !== 'string' || kodePos.length > 10)
    ) {
      addError(errors, 'kode_pos', 'Kode pos wajib diisi jika diantar.');
    } else if (!isBlank(kodePos) && (typeof kodePos !== 'string' || kodePos.length > 10)) {
      addError(errors, 'kode_pos', 'Kode pos maksimal 10 karakter.');
    }
    if (
      isDelivery &&
      (!isFiniteNumber(latitude) || Number(latitude) < -90 || Number(latitude) > 90)
    ) {
      addError(errors, 'latitude', 'Latitude wajib diisi (-90 s/d 90) jika diantar.');
    } else if (
      !isBlank(latitude) &&
      (!isFiniteNumber(latitude) || Number(latitude) < -90 || Number(latitude) > 90)
    ) {
      addError(errors, 'latitude', 'Latitude harus antara -90 dan 90.');
    }
    if (
      isDelivery &&
      (!isFiniteNumber(longitude) ||
        Number(longitude) < -180 ||
        Number(longitude) > 180)
    ) {
      addError(errors, 'longitude', 'Longitude wajib diisi (-180 s/d 180) jika diantar.');
    } else if (
      !isBlank(longitude) &&
      (!isFiniteNumber(longitude) ||
        Number(longitude) < -180 ||
        Number(longitude) > 180)
    ) {
      addError(errors, 'longitude', 'Longitude harus antara -180 dan 180.');
    }
    if (!isBlank(catatan) && (typeof catatan !== 'string' || catatan.length > 255)) {
      addError(errors, 'catatan', 'Catatan maksimal 255 karakter.');
    }
    if (!PAY_METHODS.has(metode)) {
      addError(errors, 'metode', 'Metode pembayaran harus QRIS, TRANSFER, atau TUNAI.');
    }
    throwIfErrors(errors);

    const sessionId = req.header('X-Cart-Session');
    if (!sessionId || !isUuid(sessionId)) {
      return res.status(422).json({
        success: false,
        message: 'ID sesi keranjang tidak valid.',
      });
    }

    const result = await db.withTransaction(async (client) => {
      const cartRes = await client.query(
        `SELECT * FROM keranjang
         WHERE session_id = $1
         ORDER BY id_keranjang ASC
         LIMIT 1
         FOR UPDATE`,
        [sessionId]
      );
      const cart = cartRes.rows[0];
      if (!cart) {
        throw new ValidationError({
          cart: ['Keranjang belanja tidak ditemukan.'],
        });
      }

      const itemsRes = await client.query(
        `SELECT ik.id_item, ik.id_produk, ik.jumlah_kg, p.id_produk_sumber
         FROM item_keranjang ik
         JOIN produk p ON p.id_produk = ik.id_produk
         WHERE ik.id_keranjang = $1`,
        [cart.id_keranjang]
      );
      const cartItems = itemsRes.rows;
      if (cartItems.length === 0) {
        throw new ValidationError({
          cart: ['Keranjang belanja masih kosong.'],
        });
      }

      const idSet = new Set();
      for (const item of cartItems) {
        if (item.id_produk) idSet.add(Number(item.id_produk));
        if (item.id_produk_sumber) idSet.add(Number(item.id_produk_sumber));
      }
      const productIds = Array.from(idSet).sort((a, b) => a - b);

      const lockedRes = await client.query(
        `SELECT * FROM produk
         WHERE id_produk = ANY($1::int[])
         ORDER BY id_produk ASC
         FOR UPDATE`,
        [productIds]
      );
      const products = new Map(
        lockedRes.rows.map((p) => [Number(p.id_produk), p])
      );

      const combinedQuantities = new Map();
      let subtotal = 0;
      let isPreorder = false;

      for (const item of cartItems) {
        const product = products.get(Number(item.id_produk));
        if (!product || product.status !== 'AKTIF') {
          throw new ValidationError({
            product: ['Ada produk yang sudah tidak tersedia.'],
          });
        }

        let sourceProductId;
        if (product.varian === 'SEGAR') {
          sourceProductId = Number(product.id_produk);
        } else if (product.varian === 'MARINASI') {
          sourceProductId = Number(product.id_produk_sumber);
          isPreorder = true;
        } else {
          throw new ValidationError({
            product: ['Varian produk tidak valid.'],
          });
        }

        const sourceProduct = products.get(sourceProductId);
        if (
          !sourceProduct ||
          sourceProduct.varian !== 'SEGAR' ||
          sourceProduct.status !== 'AKTIF' ||
          Number(sourceProduct.stok_kg) <= 0
        ) {
          throw new ValidationError({
            stock: [`Stok produk sumber ${product.nama} tidak tersedia.`],
          });
        }

        combinedQuantities.set(
          sourceProductId,
          (combinedQuantities.get(sourceProductId) || 0) + Number(item.jumlah_kg)
        );

        subtotal += Number(product.harga_per_kg) * Number(item.jumlah_kg);
      }

      for (const [sourceId, quantity] of combinedQuantities.entries()) {
        const sourceProduct = products.get(sourceId);
        if (quantity > Number(sourceProduct.stok_kg)) {
          throw new ValidationError({
            stock: [
              `Jumlah gabungan produk melebihi stok ${sourceProduct.nama}. ` +
                `Stok tersedia: ${sourceProduct.stok_kg} kg.`,
            ],
          });
        }
      }

      subtotal = round2(subtotal);
      // Ongkir sementara Rp0 sampai ada konfirmasi dari klien
      const total = subtotal;

      const now = new Date();
      const ymd = now.toISOString().slice(0, 10).replace(/-/g, '');
      const tanggal = now.toISOString().slice(0, 10);

      let orderId;
      while (true) {
        orderId = `RF-${ymd}-${randomCode(6)}`;
        const exists = await client.query(
          'SELECT 1 FROM pesanan WHERE id_pesanan = $1 LIMIT 1',
          [orderId]
        );
        if (exists.rows.length === 0) break;
      }

      const orderRes = await client.query(
        `INSERT INTO pesanan
           (id_pesanan, id_pelanggan, tanggal, nama_penerima, no_kontak,
            metode_terima, total, status_pesanan, is_preorder, estimasi_siap)
         VALUES ($1, NULL, $2, $3, $4, $5, $6, 'BARU', $7, NULL)
         RETURNING *`,
        [
          orderId,
          tanggal,
          namaPenerima,
          noKontak,
          metodeTerima,
          total,
          isPreorder,
        ]
      );
      const order = orderRes.rows[0];

      if (isDelivery) {
        await client.query(
          `INSERT INTO alamat_pengiriman
             (id_pesanan, alamat_lengkap, kota_kabupaten, kode_pos,
              latitude, longitude, catatan)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            order.id_pesanan,
            alamatLengkap,
            kotaKabupaten,
            kodePos,
            Number(latitude),
            Number(longitude),
            catatan ?? '',
          ]
        );
      }

      for (const item of cartItems) {
        const product = products.get(Number(item.id_produk));
        const harga = Number(product.harga_per_kg);
        const jumlah = Number(item.jumlah_kg);
        await client.query(
          `INSERT INTO detail_pesanan
             (id_pesanan, id_produk, jumlah_kg, harga_satuan, subtotal)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            order.id_pesanan,
            product.id_produk,
            jumlah,
            harga,
            round2(harga * jumlah),
          ]
        );
      }

      for (const [sourceId, quantity] of combinedQuantities.entries()) {
        const sourceProduct = products.get(sourceId);
        const nextStock = round2(Number(sourceProduct.stok_kg) - quantity);
        await client.query(
          `UPDATE produk
           SET stok_kg = $1, diperbarui_pada = NOW()
           WHERE id_produk = $2`,
          [nextStock, sourceId]
        );
      }

      await client.query(
        `INSERT INTO pembayaran
           (id_pesanan, metode, jumlah, status_bayar, waktu_bayar, bukti_ref)
         VALUES ($1, $2, $3, 'BELUM_DIBAYAR', NULL, NULL)`,
        [order.id_pesanan, metode, total]
      );

      await client.query(
        `INSERT INTO riwayat_status_pesanan
           (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
         VALUES ($1, NULL, 'BARU', NULL, NOW(), 'Pesanan berhasil dibuat.')`,
        [order.id_pesanan]
      );

      await client.query('DELETE FROM item_keranjang WHERE id_keranjang = $1', [
        cart.id_keranjang,
      ]);

      return { order, subtotal, total, isPreorder, paymentMethod: metode };
    });

    return res.status(201).json({
      success: true,
      message: 'Pesanan berhasil dibuat.',
      data: {
        id_pesanan: result.order.id_pesanan,
        tanggal: result.order.tanggal,
        status_pesanan: result.order.status_pesanan,
        is_preorder: result.isPreorder,
        estimasi_siap: result.order.estimasi_siap,
        subtotal: result.subtotal,
        total: result.total,
        metode: result.paymentMethod,
        status_bayar: 'BELUM_DIBAYAR',
      },
    });
  });

  return router;
}
