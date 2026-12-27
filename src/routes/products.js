import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import express, { Router } from 'express';
import {
  PUBLIC_PRODUCT_SELECT,
  formatPublicProduct,
} from '../domain/stock.js';
import {
  addError,
  isBlank,
  isFiniteNumber,
  isIntegerValue,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const VARIANTS = new Set(['SEGAR', 'MARINASI']);
const STATUSES = new Set(['AKTIF', 'HABIS']);
const PACKAGE_TYPES = new Set(['ECERAN', 'GROSIR']);
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const SAFE_FILENAME_RE = /^[a-z0-9-]+\.(jpg|png|webp)$/;
const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

async function fetchPackagesMap(db, productIds) {
  const map = new Map();
  if (!productIds.length) return map;
  const { rows } = await db.query(
    `SELECT id_paket, id_produk, jenis, berat_kg, harga_paket
     FROM paket_harga
     WHERE id_produk = ANY($1::int[])
     ORDER BY berat_kg ASC`,
    [productIds]
  );
  for (const r of rows) {
    const pid = Number(r.id_produk);
    if (!map.has(pid)) map.set(pid, []);
    map.get(pid).push({
      id_paket: Number(r.id_paket),
      id_produk: pid,
      jenis: r.jenis,
      berat_kg: Number(r.berat_kg),
      harga_paket: Number(r.harga_paket),
    });
  }
  return map;
}

function validatePackages(raw, errors) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    addError(errors, 'paket_harga', 'Paket harga harus berupa array.');
    return undefined;
  }
  const seen = new Set();
  const clean = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i] || {};
    const jenis = normalizeInput(item.jenis);
    const beratKg = normalizeInput(item.berat_kg);
    const hargaPaket = normalizeInput(item.harga_paket);
    if (!PACKAGE_TYPES.has(jenis)) {
      addError(errors, 'paket_harga', `Jenis paket #${i + 1} harus ECERAN atau GROSIR.`);
      continue;
    }
    if (!isFiniteNumber(beratKg) || Number(beratKg) < 1) {
      addError(errors, 'paket_harga', `Berat paket #${i + 1} minimal 1 kg.`);
      continue;
    }
    if (!isFiniteNumber(hargaPaket) || Number(hargaPaket) <= 0) {
      addError(errors, 'paket_harga', `Harga paket #${i + 1} harus lebih dari 0.`);
      continue;
    }
    const key = Number(beratKg).toFixed(2);
    if (seen.has(key)) {
      addError(errors, 'paket_harga', `Berat paket ${beratKg} kg duplikat.`);
      continue;
    }
    seen.add(key);
    clean.push({
      jenis,
      berat_kg: Number(key),
      harga_paket: Number(hargaPaket),
    });
  }
  return clean;
}

async function syncPackages(client, productId, packages) {
  if (packages === undefined) return;
  if (packages.length === 0) {
    await client.query('DELETE FROM paket_harga WHERE id_produk = $1', [productId]);
    return;
  }

  const keepWeights = packages.map((pkg) => pkg.berat_kg);
  await client.query(
    `DELETE FROM paket_harga
     WHERE id_produk = $1
       AND NOT (berat_kg = ANY($2::numeric[]))`,
    [productId, keepWeights]
  );

  for (const pkg of packages) {
    await client.query(
      `INSERT INTO paket_harga (id_produk, jenis, berat_kg, harga_paket)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id_produk, berat_kg)
       DO UPDATE SET jenis = EXCLUDED.jenis,
                     harga_paket = EXCLUDED.harga_paket,
                     diperbarui_pada = NOW()`,
      [productId, pkg.jenis, pkg.berat_kg, pkg.harga_paket]
    );
  }
}

export function createProductsRouter(db, authAdmin, options = {}) {
  const router = Router();
  const productUploadDir = path.join(
    options.uploadDir || path.resolve('storage/uploads'),
    'produk'
  );
  const rawImageParser = express.raw({
    type: ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'],
    limit: MAX_IMAGE_BYTES,
  });

  // GET /api/uploads/produk/:filename (sajikan foto produk yang diunggah lokal)
  router.get('/uploads/produk/:filename', async (req, res) => {
    const filename = String(req.params.filename || '');
    if (!SAFE_FILENAME_RE.test(filename)) {
      return res.status(404).json({ message: 'File tidak ditemukan.' });
    }
    const ext = filename.split('.').pop();
    const filePath = path.join(productUploadDir, filename);
    try {
      const buf = await fs.readFile(filePath);
      res.setHeader('Content-Type', MIME_BY_EXT[ext]);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.send(buf);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return res.status(404).json({ message: 'File tidak ditemukan.' });
      }
      throw err;
    }
  });

  // POST /api/admin/products/upload (unggah foto produk JPG/PNG/WebP maks 3 MB)
  router.post('/admin/products/upload', authAdmin, rawImageParser, async (req, res) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(422).json({
        success: false,
        message: 'File gambar wajib dikirim (JPG, PNG, atau WebP).',
      });
    }
    if (buf.length > MAX_IMAGE_BYTES) {
      return res.status(413).json({
        success: false,
        message: 'Ukuran file maksimal 3 MB.',
      });
    }
    const detected = detectImageType(buf);
    if (!detected) {
      return res.status(422).json({
        success: false,
        message: 'Format gambar tidak didukung. Gunakan file JPG, PNG, atau WebP asli.',
      });
    }

    await fs.mkdir(productUploadDir, { recursive: true });
    const filename = `produk-${crypto.randomUUID()}.${detected.ext}`;
    await fs.writeFile(path.join(productUploadDir, filename), buf);

    return res.status(201).json({
      success: true,
      message: 'Foto produk berhasil diunggah.',
      data: {
        foto_url: `/api/uploads/produk/${filename}`,
        filename,
        size: buf.length,
        mime: detected.mime,
      },
    });
  });

  // GET /api/products (1 query produk + 1 query paket_harga, bebas N+1)
  router.get('/products', async (_req, res) => {
    const { rows } = await db.query(
      `${PUBLIC_PRODUCT_SELECT}
       WHERE p.status = 'AKTIF'
       ORDER BY p.dibuat_pada DESC`
    );
    const pkgMap = await fetchPackagesMap(
      db,
      rows.map((r) => Number(r.id_produk))
    );

    return res.json({
      success: true,
      message: 'Data produk berhasil diambil.',
      data: rows.map((r) =>
        formatPublicProduct(r, pkgMap.get(Number(r.id_produk)) || [])
      ),
    });
  });

  // GET /api/products/:id (ID numerik atau slug)
  router.get('/products/:id', async (req, res) => {
    const key = req.params.id;
    const byId = /^\d+$/.test(key);
    const { rows } = await db.query(
      `${PUBLIC_PRODUCT_SELECT}
       WHERE ${byId ? 'p.id_produk' : 'p.slug'} = $1 AND p.status = 'AKTIF'
       LIMIT 1`,
      [byId ? Number(key) : key]
    );

    if (!rows[0]) {
      return res.status(404).json({
        success: false,
        message: 'Produk tidak ditemukan.',
      });
    }

    const pkgMap = await fetchPackagesMap(db, [Number(rows[0].id_produk)]);
    return res.json({
      success: true,
      message: 'Detail produk berhasil diambil.',
      data: formatPublicProduct(
        rows[0],
        pkgMap.get(Number(rows[0].id_produk)) || []
      ),
    });
  });

  // GET /api/admin/products
  router.get('/admin/products', authAdmin, async (_req, res) => {
    const { rows } = await db.query(
      'SELECT * FROM produk ORDER BY dibuat_pada DESC'
    );
    const pkgMap = await fetchPackagesMap(
      db,
      rows.map((r) => Number(r.id_produk))
    );
    return res.json({
      success: true,
      data: rows.map((r) => ({
        ...r,
        paket_harga: pkgMap.get(Number(r.id_produk)) || [],
      })),
    });
  });

  // POST /api/admin/products
  router.post('/admin/products', authAdmin, async (req, res) => {
    const body = req.body || {};
    const nama = normalizeInput(body.nama);
    const slug = normalizeInput(body.slug) || (nama ? slugify(nama) : null);
    const kategori = normalizeInput(body.kategori);
    const varian = normalizeInput(body.varian);
    const hargaPerKg = normalizeInput(body.harga_per_kg);
    const stokKg = normalizeInput(body.stok_kg);
    const fotoUrl = normalizeInput(body.foto_url) ?? '';
    const deskripsi = normalizeInput(body.deskripsi) ?? '';
    const status = normalizeInput(body.status);
    const label = normalizeInput(body.label);
    const lamaPoHari = normalizeInput(body.lama_po_hari);
    const idProdukSumber = normalizeInput(body.id_produk_sumber);

    const errors = {};
    if (isBlank(nama) || typeof nama !== 'string' || nama.length > 100) {
      addError(errors, 'nama', 'Nama produk wajib diisi (maks 100 karakter).');
    }
    if (isBlank(slug) || typeof slug !== 'string' || slug.length > 120) {
      addError(errors, 'slug', 'Slug produk wajib diisi (maks 120 karakter).');
    }
    if (!isBlank(label) && (typeof label !== 'string' || label.length > 50)) {
      addError(errors, 'label', 'Label produk maksimal 50 karakter.');
    }
    if (
      isBlank(kategori) ||
      typeof kategori !== 'string' ||
      kategori.length > 50
    ) {
      addError(errors, 'kategori', 'Kategori wajib diisi (maks 50 karakter).');
    }
    if (!VARIANTS.has(varian)) {
      addError(errors, 'varian', 'Varian harus SEGAR atau MARINASI.');
    }
    if (!isFiniteNumber(hargaPerKg) || Number(hargaPerKg) < 0) {
      addError(errors, 'harga_per_kg', 'Harga per kg harus angka >= 0.');
    }
    if (varian === 'SEGAR' && isBlank(stokKg)) {
      addError(errors, 'stok_kg', 'Stok kg wajib diisi untuk produk SEGAR.');
    } else if (!isBlank(stokKg) && (!isFiniteNumber(stokKg) || Number(stokKg) < 0)) {
      addError(errors, 'stok_kg', 'Stok kg harus angka >= 0.');
    }
    if (typeof fotoUrl !== 'string' || fotoUrl.length > 255) {
      addError(errors, 'foto_url', 'Foto URL maksimal 255 karakter.');
    }
    if (typeof deskripsi !== 'string') {
      addError(errors, 'deskripsi', 'Deskripsi harus berupa teks.');
    }
    if (!STATUSES.has(status)) {
      addError(errors, 'status', 'Status harus AKTIF atau HABIS.');
    }
    if (!isIntegerValue(lamaPoHari) || Number(lamaPoHari) < 0) {
      addError(errors, 'lama_po_hari', 'Lama PO hari harus bilangan bulat >= 0.');
    }
    if (varian === 'MARINASI' && isBlank(idProdukSumber)) {
      addError(
        errors,
        'id_produk_sumber',
        'Produk sumber wajib diisi untuk produk MARINASI.'
      );
    } else if (!isBlank(idProdukSumber) && !isIntegerValue(idProdukSumber)) {
      addError(errors, 'id_produk_sumber', 'ID produk sumber harus bilangan bulat.');
    }
    const packages = validatePackages(body.paket_harga, errors);
    throwIfErrors(errors);

    const finalStokKg = varian === 'MARINASI' ? null : Number(stokKg);
    const finalSumberId =
      varian === 'MARINASI' ? Number(idProdukSumber) : null;

    if (finalSumberId !== null) {
      const srcRes = await db.query(
        'SELECT id_produk, varian FROM produk WHERE id_produk = $1 LIMIT 1',
        [finalSumberId]
      );
      const sumber = srcRes.rows[0];
      if (!sumber) {
        addError(errors, 'id_produk_sumber', 'Produk sumber tidak ditemukan.');
        throwIfErrors(errors);
      }
      if (sumber.varian !== 'SEGAR') {
        return res.status(422).json({
          success: false,
          message: 'Produk sumber harus memiliki varian SEGAR.',
        });
      }
    }

    const saved = await db.withTransaction(async (client) => {
      const inserted = await client.query(
        `INSERT INTO produk
           (slug, nama, kategori, varian, harga_per_kg, stok_kg, foto_url,
            deskripsi, status, label, lama_po_hari, id_produk_sumber)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          slug,
          nama,
          kategori,
          varian,
          Number(hargaPerKg),
          finalStokKg,
          fotoUrl,
          deskripsi,
          status,
          label ?? null,
          Number(lamaPoHari),
          finalSumberId,
        ]
      );
      const row = inserted.rows[0];
      await syncPackages(client, row.id_produk, packages);
      const pkgMap = await fetchPackagesMap(client, [Number(row.id_produk)]);
      return { ...row, paket_harga: pkgMap.get(Number(row.id_produk)) || [] };
    });

    return res.status(201).json({
      success: true,
      message: 'Produk berhasil ditambahkan.',
      data: saved,
    });
  });

  // PUT /api/admin/products/:product
  router.put('/admin/products/:product', authAdmin, async (req, res) => {
    const id = req.params.product;
    if (!/^\d+$/.test(id)) {
      return res.status(404).json({ message: 'Produk tidak ditemukan.' });
    }

    const existingRes = await db.query(
      'SELECT * FROM produk WHERE id_produk = $1 LIMIT 1',
      [Number(id)]
    );
    const product = existingRes.rows[0];
    if (!product) {
      return res.status(404).json({ message: 'Produk tidak ditemukan.' });
    }

    const body = req.body || {};
    const validated = {};
    const errors = {};
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

    if (has('nama')) {
      const v = normalizeInput(body.nama);
      if (isBlank(v) || typeof v !== 'string' || v.length > 100) {
        addError(errors, 'nama', 'Nama produk wajib diisi (maks 100 karakter).');
      } else validated.nama = v;
    }
    if (has('slug')) {
      const v = normalizeInput(body.slug);
      if (isBlank(v) || typeof v !== 'string' || v.length > 120) {
        addError(errors, 'slug', 'Slug produk wajib diisi (maks 120 karakter).');
      } else validated.slug = v;
    }
    if (has('label')) {
      const v = normalizeInput(body.label);
      if (v === null) {
        validated.label = null;
      } else if (typeof v !== 'string' || v.length > 50) {
        addError(errors, 'label', 'Label produk maksimal 50 karakter.');
      } else validated.label = v;
    }
    if (has('kategori')) {
      const v = normalizeInput(body.kategori);
      if (isBlank(v) || typeof v !== 'string' || v.length > 50) {
        addError(errors, 'kategori', 'Kategori wajib diisi (maks 50 karakter).');
      } else validated.kategori = v;
    }
    if (has('varian')) {
      const v = normalizeInput(body.varian);
      if (!VARIANTS.has(v)) {
        addError(errors, 'varian', 'Varian harus SEGAR atau MARINASI.');
      } else validated.varian = v;
    }
    if (has('harga_per_kg')) {
      const v = normalizeInput(body.harga_per_kg);
      if (!isFiniteNumber(v) || Number(v) < 0) {
        addError(errors, 'harga_per_kg', 'Harga per kg harus angka >= 0.');
      } else validated.harga_per_kg = Number(v);
    }
    if (has('stok_kg')) {
      const v = normalizeInput(body.stok_kg);
      if (v === null) {
        validated.stok_kg = null;
      } else if (!isFiniteNumber(v) || Number(v) < 0) {
        addError(errors, 'stok_kg', 'Stok kg harus angka >= 0.');
      } else validated.stok_kg = Number(v);
    }
    if (has('foto_url')) {
      const v = normalizeInput(body.foto_url) ?? '';
      if (typeof v !== 'string' || v.length > 255) {
        addError(errors, 'foto_url', 'Foto URL maksimal 255 karakter.');
      } else validated.foto_url = v;
    }
    if (has('deskripsi')) {
      const v = normalizeInput(body.deskripsi) ?? '';
      if (typeof v !== 'string') {
        addError(errors, 'deskripsi', 'Deskripsi harus berupa teks.');
      } else validated.deskripsi = v;
    }
    if (has('status')) {
      const v = normalizeInput(body.status);
      if (!STATUSES.has(v)) {
        addError(errors, 'status', 'Status harus AKTIF atau HABIS.');
      } else validated.status = v;
    }
    if (has('lama_po_hari')) {
      const v = normalizeInput(body.lama_po_hari);
      if (!isIntegerValue(v) || Number(v) < 0) {
        addError(errors, 'lama_po_hari', 'Lama PO hari harus bilangan bulat >= 0.');
      } else validated.lama_po_hari = Number(v);
    }
    if (has('id_produk_sumber')) {
      const v = normalizeInput(body.id_produk_sumber);
      if (v === null) {
        validated.id_produk_sumber = null;
      } else if (!isIntegerValue(v)) {
        addError(errors, 'id_produk_sumber', 'ID produk sumber harus bilangan bulat.');
      } else {
        const srcCheck = await db.query(
          'SELECT id_produk FROM produk WHERE id_produk = $1 LIMIT 1',
          [Number(v)]
        );
        if (!srcCheck.rows[0]) {
          addError(errors, 'id_produk_sumber', 'Produk sumber tidak ditemukan.');
        } else {
          validated.id_produk_sumber = Number(v);
        }
      }
    }
    const packages = has('paket_harga')
      ? validatePackages(body.paket_harga, errors)
      : undefined;
    throwIfErrors(errors);

    const varian = validated.varian ?? product.varian;

    if (varian === 'MARINASI') {
      if (product.varian === 'SEGAR') {
        const derived = await db.query(
          'SELECT 1 FROM produk WHERE id_produk_sumber = $1 LIMIT 1',
          [product.id_produk]
        );
        if (derived.rows.length > 0) {
          return res.status(422).json({
            success: false,
            message: 'Produk ini masih menjadi sumber stok produk marinasi lain.',
          });
        }
      }

      const sumberId = has('id_produk_sumber')
        ? validated.id_produk_sumber
        : product.id_produk_sumber;

      if (!sumberId) {
        return res.status(422).json({
          success: false,
          message: 'Produk marinasi harus memiliki produk sumber.',
        });
      }

      if (Number(sumberId) === Number(product.id_produk)) {
        return res.status(422).json({
          success: false,
          message: 'Produk tidak boleh menjadi sumber bagi dirinya sendiri.',
        });
      }

      const srcRes = await db.query(
        'SELECT id_produk, varian FROM produk WHERE id_produk = $1 LIMIT 1',
        [Number(sumberId)]
      );
      const sumber = srcRes.rows[0];
      if (!sumber) {
        return res.status(404).json({ message: 'Produk sumber tidak ditemukan.' });
      }
      if (sumber.varian !== 'SEGAR') {
        return res.status(422).json({
          success: false,
          message: 'Produk sumber harus memiliki varian SEGAR.',
        });
      }

      validated.stok_kg = null;
    } else {
      const nextStok = has('stok_kg') ? validated.stok_kg : product.stok_kg;
      if (nextStok === null || nextStok === undefined) {
        return res.status(422).json({
          success: false,
          message: 'Produk segar wajib memiliki stok_kg.',
        });
      }
      validated.id_produk_sumber = null;
    }

    const updated = await db.withTransaction(async (client) => {
      const keys = Object.keys(validated);
      let row = product;
      if (keys.length > 0) {
        const sets = keys.map((k, i) => `${k} = $${i + 1}`);
        sets.push('diperbarui_pada = NOW()');
        const values = keys.map((k) => validated[k]);
        values.push(product.id_produk);
        const resUpd = await client.query(
          `UPDATE produk SET ${sets.join(', ')}
           WHERE id_produk = $${values.length}
           RETURNING *`,
          values
        );
        row = resUpd.rows[0];
      }
      await syncPackages(client, product.id_produk, packages);
      const pkgMap = await fetchPackagesMap(client, [Number(product.id_produk)]);
      return { ...row, paket_harga: pkgMap.get(Number(product.id_produk)) || [] };
    });

    return res.json({
      success: true,
      message: 'Produk berhasil diperbarui.',
      data: updated,
    });
  });

  // DELETE /api/admin/products/:product
  router.delete('/admin/products/:product', authAdmin, async (req, res) => {
    const id = req.params.product;
    if (!/^\d+$/.test(id)) {
      return res.status(404).json({ message: 'Produk tidak ditemukan.' });
    }
    const productId = Number(id);

    const existing = await db.query(
      'SELECT * FROM produk WHERE id_produk = $1 LIMIT 1',
      [productId]
    );
    if (!existing.rows[0]) {
      return res.status(404).json({ message: 'Produk tidak ditemukan.' });
    }

    // Tolak hapus produk segar yang masih jadi sumber stok varian marinasi (Activity Tab 6)
    const derived = await db.query(
      'SELECT 1 FROM produk WHERE id_produk_sumber = $1 LIMIT 1',
      [productId]
    );
    if (derived.rows.length > 0) {
      return res.status(422).json({
        success: false,
        message: 'Produk ini masih menjadi sumber stok produk marinasi lain.',
      });
    }

    const usedInOrder = await db.query(
      'SELECT 1 FROM detail_pesanan WHERE id_produk = $1 LIMIT 1',
      [productId]
    );
    if (usedInOrder.rows.length > 0) {
      const updated = await db.query(
        `UPDATE produk
         SET status = 'HABIS', diperbarui_pada = NOW()
         WHERE id_produk = $1
         RETURNING *`,
        [productId]
      );
      return res.json({
        success: true,
        deleted: false,
        message: 'Produk memiliki riwayat pesanan sehingga dinonaktifkan (HABIS).',
        data: updated.rows[0],
      });
    }

    await db.query('DELETE FROM item_keranjang WHERE id_produk = $1', [productId]);
    await db.query('DELETE FROM produk WHERE id_produk = $1', [productId]);

    return res.json({
      success: true,
      deleted: true,
      message: 'Produk berhasil dihapus dari katalog.',
      data: { id_produk: productId },
    });
  });

  return router;
}
