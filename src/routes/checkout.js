import crypto from 'node:crypto';
import { Router } from 'express';
import { calculateShippingAsync } from '../domain/shipping.js';
import { fromCentiKg, restoreOrderStock, toCentiKg } from '../domain/stock.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import {
  HttpError,
  ValidationError,
  addError,
  isBlank,
  isFiniteNumber,
  isIntegerValue,
  isUuid,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const RECEIVE_METHODS = new Set(['DIANTAR', 'AMBIL_SENDIRI']);
const PAY_METHODS = new Set(['QRIS']);
const KODE_POS_RE = /^\d{5}$/;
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

function formatYmdInTz(date, timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
    .format(date)
    .replace(/-/g, '');
}

export function createCheckoutRouter(
  db,
  { timezone, paymentExpireMinutes, shipping, mapboxToken },
  optionalCustomer
) {
  const router = Router();
  const checkoutLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });
  const withOptCustomer = optionalCustomer || ((_req, _res, next) => next());

  // POST /api/ongkir/hitung (Mapbox Directions API bila token ada, fallback Haversine)
  router.post('/ongkir/hitung', async (req, res) => {
    const body = req.body || {};
    const rawMetode = normalizeInput(body.metode_terima);
    const metodeTerima =
      rawMetode === 'diantar'
        ? 'DIANTAR'
        : rawMetode === 'ambil'
          ? 'AMBIL_SENDIRI'
          : rawMetode;
    const beratKg = normalizeInput(body.berat_kg);
    const lat = normalizeInput(body.lat ?? body.latitude);
    const lng = normalizeInput(body.lng ?? body.longitude);

    const errors = {};
    if (!RECEIVE_METHODS.has(metodeTerima)) {
      addError(errors, 'metode_terima', 'Metode terima harus DIANTAR atau AMBIL_SENDIRI.');
    }
    if (!isFiniteNumber(beratKg) || Number(beratKg) <= 0) {
      addError(errors, 'berat_kg', 'Berat kg harus lebih dari 0.');
    }
    if (metodeTerima === 'DIANTAR') {
      if (!isFiniteNumber(lat) || Number(lat) < -90 || Number(lat) > 90) {
        addError(errors, 'lat', 'Latitude wajib diisi (-90 s/d 90).');
      }
      if (!isFiniteNumber(lng) || Number(lng) < -180 || Number(lng) > 180) {
        addError(errors, 'lng', 'Longitude wajib diisi (-180 s/d 180).');
      }
    }
    throwIfErrors(errors);

    const calc = await calculateShippingAsync(
      {
        lat: Number(lat),
        lng: Number(lng),
        beratKg: Number(beratKg),
        metodeTerima,
      },
      shipping,
      mapboxToken
    );

    if (!calc.dalam_jabodetabek) {
      return res.status(422).json({
        success: false,
        message: calc.keterangan,
        data: calc,
      });
    }

    return res.json({
      success: true,
      data: calc,
    });
  });

  // POST /api/checkout (mendukung items[] langsung ATAU X-Cart-Session + paket_harga + pelanggan login)
  router.post('/checkout', checkoutLimiter, withOptCustomer, async (req, res) => {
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
    const metode = normalizeInput(body.metode || 'QRIS');
    const directItems = Array.isArray(body.items) ? body.items : null;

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
    }
    if (
      isDelivery &&
      (isBlank(kodePos) || typeof kodePos !== 'string' || !KODE_POS_RE.test(kodePos))
    ) {
      addError(errors, 'kode_pos', 'Kode pos wajib terdiri dari 5 digit angka.');
    }
    if (
      isDelivery &&
      (!isFiniteNumber(latitude) || Number(latitude) < -90 || Number(latitude) > 90)
    ) {
      addError(errors, 'latitude', 'Latitude wajib diisi (-90 s/d 90) jika diantar.');
    }
    if (
      isDelivery &&
      (!isFiniteNumber(longitude) ||
        Number(longitude) < -180 ||
        Number(longitude) > 180)
    ) {
      addError(errors, 'longitude', 'Longitude wajib diisi (-180 s/d 180) jika diantar.');
    }
    if (!isBlank(catatan) && (typeof catatan !== 'string' || catatan.length > 255)) {
      addError(errors, 'catatan', 'Catatan maksimal 255 karakter.');
    }
    if (!PAY_METHODS.has(metode)) {
      addError(errors, 'metode', 'Metode pembayaran hanya mendukung QRIS.');
    }

    if (directItems) {
      if (directItems.length === 0) {
        addError(errors, 'items', 'Item pesanan tidak boleh kosong.');
      }
      for (const it of directItems) {
        if (isBlank(it?.id_produk) && isBlank(it?.slug)) {
          addError(errors, 'items', 'Setiap item wajib memiliki id_produk atau slug.');
          break;
        }
        const centi = isFiniteNumber(it?.jumlah_kg) ? toCentiKg(it.jumlah_kg) : -1;
        if (centi < 100 || centi % 50 !== 0) {
          addError(errors, 'items', 'Jumlah kg setiap item minimal 1 kg (kelipatan 0,5 kg).');
          break;
        }
        if (!isBlank(it?.id_paket) && !isIntegerValue(it.id_paket)) {
          addError(errors, 'items', 'ID paket harus bilangan bulat.');
          break;
        }
      }
    }
    throwIfErrors(errors);

    const sessionId = req.header('X-Cart-Session');
    if (!directItems && (!sessionId || !isUuid(sessionId))) {
      return res.status(422).json({
        success: false,
        message: 'ID sesi keranjang tidak valid.',
      });
    }

    const customerId = req.customer?.id_pelanggan ?? null;

    const result = await db.withTransaction(async (client) => {
      let cart = null;
      let rawItems = [];

      if (directItems) {
        const numericIds = [];
        const slugs = [];
        for (const it of directItems) {
          if (!isBlank(it.id_produk) && /^\d+$/.test(String(it.id_produk))) {
            numericIds.push(Number(it.id_produk));
          } else if (!isBlank(it.slug)) {
            slugs.push(String(it.slug));
          }
        }

        const lookupRes = await client.query(
          `SELECT id_produk, slug, id_produk_sumber
           FROM produk
           WHERE id_produk = ANY($1::int[]) OR slug = ANY($2::varchar[])`,
          [numericIds, slugs]
        );
        const byId = new Map(lookupRes.rows.map((r) => [Number(r.id_produk), r]));
        const bySlug = new Map(lookupRes.rows.map((r) => [r.slug, r]));

        for (const it of directItems) {
          const found = !isBlank(it.id_produk)
            ? byId.get(Number(it.id_produk))
            : bySlug.get(String(it.slug));
          if (!found) {
            throw new ValidationError({
              product: ['Ada produk yang tidak ditemukan.'],
            });
          }
          rawItems.push({
            id_produk: Number(found.id_produk),
            id_produk_sumber: found.id_produk_sumber,
            id_paket: !isBlank(it.id_paket) ? Number(it.id_paket) : null,
            jumlah_kg: Number(it.jumlah_kg),
          });
        }
      } else {
        const cartRes = await client.query(
          `SELECT * FROM keranjang
           WHERE session_id = $1
           FOR UPDATE`,
          [sessionId]
        );
        cart = cartRes.rows[0];
        if (!cart) {
          throw new ValidationError({
            cart: ['Keranjang belanja tidak ditemukan.'],
          });
        }

        const itemsRes = await client.query(
          `SELECT ik.id_item, ik.id_produk, ik.id_paket, ik.jumlah_kg, p.id_produk_sumber
           FROM item_keranjang ik
           JOIN produk p ON p.id_produk = ik.id_produk
           WHERE ik.id_keranjang = $1`,
          [cart.id_keranjang]
        );
        rawItems = itemsRes.rows;
        if (rawItems.length === 0) {
          throw new ValidationError({
            cart: ['Keranjang belanja masih kosong.'],
          });
        }
      }

      const idSet = new Set();
      const paketIds = new Set();
      for (const item of rawItems) {
        if (item.id_produk) idSet.add(Number(item.id_produk));
        if (item.id_produk_sumber) idSet.add(Number(item.id_produk_sumber));
        if (item.id_paket) paketIds.add(Number(item.id_paket));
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

      const paketMap = new Map();
      if (paketIds.size > 0) {
        const pkgRes = await client.query(
          `SELECT id_paket, id_produk, jenis, berat_kg, harga_paket
           FROM paket_harga
           WHERE id_paket = ANY($1::int[])`,
          [Array.from(paketIds)]
        );
        for (const pkg of pkgRes.rows) {
          paketMap.set(Number(pkg.id_paket), pkg);
        }
      }

      const combinedCenti = new Map();
      const lineDetails = [];
      let subtotal = 0;
      let totalCentiKg = 0;
      let isPreorder = false;

      for (const item of rawItems) {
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
          toCentiKg(sourceProduct.stok_kg) <= 0
        ) {
          throw new ValidationError({
            stock: [`Stok produk sumber ${product.nama} tidak tersedia.`],
          });
        }

        const itemCenti = toCentiKg(item.jumlah_kg);
        if (itemCenti < 100 || itemCenti % 50 !== 0) {
          throw new ValidationError({
            items: ['Jumlah kg setiap item minimal 1 kg (kelipatan 0,5 kg).'],
          });
        }
        totalCentiKg += itemCenti;
        combinedCenti.set(
          sourceProductId,
          (combinedCenti.get(sourceProductId) || 0) + itemCenti
        );

        let hargaSatuan = Number(product.harga_per_kg);
        const jumlah = fromCentiKg(itemCenti);
        let lineSubtotal = round2(hargaSatuan * jumlah);
        let idPaketFinal = null;

        if (item.id_paket != null) {
          const pkg = paketMap.get(Number(item.id_paket));
          if (!pkg || Number(pkg.id_produk) !== Number(product.id_produk)) {
            throw new ValidationError({
              id_paket: [`Paket harga tidak valid untuk ${product.nama}.`],
            });
          }
          const pkgCenti = toCentiKg(pkg.berat_kg);
          hargaSatuan = round2(Number(pkg.harga_paket) / Number(pkg.berat_kg));
          lineSubtotal = round2((Number(pkg.harga_paket) * itemCenti) / pkgCenti);
          idPaketFinal = Number(pkg.id_paket);
        }

        subtotal = round2(subtotal + lineSubtotal);
        lineDetails.push({
          id_produk: product.id_produk,
          id_paket: idPaketFinal,
          jumlah_kg: jumlah,
          harga_satuan: hargaSatuan,
          subtotal: lineSubtotal,
        });
      }

      for (const [sourceId, reqCenti] of combinedCenti.entries()) {
        const sourceProduct = products.get(sourceId);
        if (reqCenti > toCentiKg(sourceProduct.stok_kg)) {
          throw new ValidationError({
            stock: [
              `Jumlah gabungan produk melebihi stok ${sourceProduct.nama}. ` +
                `Stok tersedia: ${sourceProduct.stok_kg} kg.`,
            ],
          });
        }
      }

      const shippingCalc = await calculateShippingAsync(
        {
          lat: Number(latitude),
          lng: Number(longitude),
          beratKg: fromCentiKg(totalCentiKg),
          metodeTerima,
        },
        shipping,
        mapboxToken
      );
      if (!shippingCalc.dalam_jabodetabek) {
        throw new HttpError(422, {
          success: false,
          message: shippingCalc.keterangan,
        });
      }

      const biayaOngkir = shippingCalc.ongkir;
      const jarakKm = isDelivery ? shippingCalc.jarak_km : null;
      const total = round2(subtotal + biayaOngkir);

      const now = new Date();
      const ymd = formatYmdInTz(now, timezone);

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
            catatan, metode_terima, jarak_km, biaya_ongkir, total,
            status_pesanan, is_preorder, estimasi_siap)
         VALUES ($1, $2, NOW(), $3, $4, $5, $6, $7, $8, $9, 'BARU', $10, NULL)
         RETURNING *`,
        [
          orderId,
          customerId,
          namaPenerima,
          noKontak,
          catatan ?? null,
          metodeTerima,
          jarakKm,
          biayaOngkir,
          total,
          isPreorder,
        ]
      );
      const order = orderRes.rows[0];

      if (isDelivery) {
        await client.query(
          `INSERT INTO alamat_pengiriman
             (id_pesanan, alamat_lengkap, kota_kabupaten, kode_pos,
              latitude, longitude)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            order.id_pesanan,
            alamatLengkap,
            kotaKabupaten,
            kodePos,
            Number(latitude),
            Number(longitude),
          ]
        );
      }

      for (const d of lineDetails) {
        await client.query(
          `INSERT INTO detail_pesanan
             (id_pesanan, id_produk, id_paket, jumlah_kg, harga_satuan, subtotal)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            order.id_pesanan,
            d.id_produk,
            d.id_paket,
            d.jumlah_kg,
            d.harga_satuan,
            d.subtotal,
          ]
        );
      }

      for (const [sourceId, usedCenti] of combinedCenti.entries()) {
        const sourceProduct = products.get(sourceId);
        const nextStock = fromCentiKg(toCentiKg(sourceProduct.stok_kg) - usedCenti);
        await client.query(
          `UPDATE produk
           SET stok_kg = $1, diperbarui_pada = NOW()
           WHERE id_produk = $2`,
          [nextStock, sourceId]
        );
      }

      const expiresAt = new Date(
        Date.now() + paymentExpireMinutes * 60 * 1000
      ).toISOString();

      await client.query(
        `INSERT INTO pembayaran
           (id_pesanan, metode, jumlah, status_bayar, qris_url,
            kedaluwarsa_pada, waktu_bayar, bukti_ref)
         VALUES ($1, $2, $3, 'BELUM_DIBAYAR', NULL, $4, NULL, NULL)`,
        [order.id_pesanan, metode, total, expiresAt]
      );

      await client.query(
        `INSERT INTO riwayat_status_pesanan
           (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
         VALUES ($1, NULL, 'BARU', NULL, NOW(), 'Pesanan berhasil dibuat.')`,
        [order.id_pesanan]
      );

      if (cart) {
        await client.query('DELETE FROM keranjang WHERE id_keranjang = $1', [
          cart.id_keranjang,
        ]);
      }

      return {
        order,
        subtotal,
        biayaOngkir,
        jarakKm,
        total,
        isPreorder,
        paymentMethod: metode,
        kedaluwarsaPada: expiresAt,
      };
    });

    return res.status(201).json({
      success: true,
      message: 'Pesanan berhasil dibuat.',
      data: {
        id_pesanan: result.order.id_pesanan,
        id_pelanggan: result.order.id_pelanggan ?? null,
        tanggal: result.order.tanggal,
        status_pesanan: result.order.status_pesanan,
        is_preorder: result.isPreorder,
        estimasi_siap: result.order.estimasi_siap,
        subtotal: result.subtotal,
        jarak_km: result.jarakKm,
        biaya_ongkir: result.biayaOngkir,
        total: result.total,
        metode: result.paymentMethod,
        status_bayar: 'BELUM_DIBAYAR',
        kedaluwarsa_pada: result.kedaluwarsaPada,
      },
    });
  });

  // POST /api/orders/:id_pesanan/cancel (pembatalan pesanan belum dibayar saat pelanggan tutup/batal QRIS)
  router.post('/orders/:id_pesanan/cancel', async (req, res) => {
    const id = String(req.params.id_pesanan || '').trim().toUpperCase();
    const alasan =
      normalizeInput(req.body?.catatan) || 'Dibatalkan oleh pelanggan sebelum pembayaran.';

    const outcome = await db.withTransaction(async (client) => {
      const orderRes = await client.query(
        'SELECT * FROM pesanan WHERE id_pesanan = $1 FOR UPDATE',
        [id]
      );
      const order = orderRes.rows[0];
      if (!order) return { code: 404, message: 'Pesanan tidak ditemukan.' };
      if (order.status_pesanan === 'DIBATALKAN') {
        return { code: 200, alreadyCancelled: true, id_pesanan: id };
      }
      if (order.status_pesanan !== 'BARU') {
        return {
          code: 422,
          message: 'Pesanan yang sudah diproses tidak dapat dibatalkan di sini.',
        };
      }

      const paidCheck = await client.query(
        `SELECT 1 FROM pembayaran
         WHERE id_pesanan = $1 AND status_bayar = 'TERBAYAR'
         LIMIT 1`,
        [id]
      );
      if (paidCheck.rows.length > 0) {
        return {
          code: 422,
          message: 'Pesanan yang sudah dibayar tidak dapat dibatalkan pelanggan.',
        };
      }

      await restoreOrderStock(client, [id]);
      await client.query(
        `UPDATE pembayaran
         SET status_bayar = 'GAGAL', diperbarui_pada = NOW()
         WHERE id_pesanan = $1 AND status_bayar = 'BELUM_DIBAYAR'`,
        [id]
      );
      await client.query(
        `UPDATE pesanan
         SET status_pesanan = 'DIBATALKAN', diperbarui_pada = NOW()
         WHERE id_pesanan = $1`,
        [id]
      );
      await client.query(
        `INSERT INTO riwayat_status_pesanan
           (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
         VALUES ($1, 'BARU', 'DIBATALKAN', NULL, NOW(), $2)`,
        [id, alasan.slice(0, 255)]
      );

      return { code: 200, id_pesanan: id, status_pesanan: 'DIBATALKAN' };
    });

    if (outcome.code !== 200) {
      return res.status(outcome.code).json({
        success: false,
        message: outcome.message,
      });
    }

    return res.json({
      success: true,
      message: 'Pesanan dibatalkan dan stok dikembalikan.',
      data: outcome,
    });
  });

  // GET /api/orders/:id_pesanan (pelacakan pesanan publik)
  router.get('/orders/:id_pesanan', async (req, res) => {
    const id = String(req.params.id_pesanan || '').trim().toUpperCase();
    const orderRes = await db.query(
      'SELECT * FROM pesanan WHERE id_pesanan = $1 LIMIT 1',
      [id]
    );
    const order = orderRes.rows[0];
    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Pesanan tidak ditemukan.',
      });
    }

    const [itemsRes, addrRes, payRes, histRes] = await Promise.all([
      db.query(
        `SELECT dp.id_detail, dp.id_produk, dp.id_paket, dp.jumlah_kg,
                dp.harga_satuan, dp.subtotal, p.slug, p.nama, p.varian
         FROM detail_pesanan dp
         JOIN produk p ON p.id_produk = dp.id_produk
         WHERE dp.id_pesanan = $1
         ORDER BY dp.id_detail ASC`,
        [order.id_pesanan]
      ),
      db.query(
        'SELECT * FROM alamat_pengiriman WHERE id_pesanan = $1 LIMIT 1',
        [order.id_pesanan]
      ),
      db.query(
        `SELECT id_pembayaran, metode, jumlah, status_bayar, qris_url,
                kedaluwarsa_pada, waktu_bayar
         FROM pembayaran
         WHERE id_pesanan = $1
         ORDER BY id_pembayaran DESC
         LIMIT 1`,
        [order.id_pesanan]
      ),
      db.query(
        `SELECT status_lama, status_baru, waktu_ubah, catatan
         FROM riwayat_status_pesanan
         WHERE id_pesanan = $1
         ORDER BY waktu_ubah ASC`,
        [order.id_pesanan]
      ),
    ]);

    const payment = payRes.rows[0] || null;
    return res.json({
      success: true,
      data: {
        ...order,
        status_bayar: payment?.status_bayar ?? 'BELUM_DIBAYAR',
        metode_bayar: payment?.metode ?? 'QRIS',
        waktu_bayar: payment?.waktu_bayar ?? null,
        kedaluwarsa_pada: payment?.kedaluwarsa_pada ?? null,
        qris_url: payment?.qris_url ?? null,
        alamat: addrRes.rows[0] || null,
        items: itemsRes.rows,
        riwayat: histRes.rows,
      },
    });
  });

  return router;
}
