import { Router } from 'express';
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

export function createProductsRouter(db, authAdmin) {
  const router = Router();

  // GET /api/products (katalog publik)
  router.get('/products', async (_req, res) => {
    const { rows: products } = await db.query(
      `SELECT id_produk, nama, kategori, varian, harga_per_kg, stok_kg,
              foto_url, deskripsi, lama_po_hari, id_produk_sumber, status
       FROM produk
       WHERE status = 'AKTIF'
       ORDER BY dibuat_pada DESC`
    );

    const data = [];
    for (const product of products) {
      let tersedia = false;
      if (product.varian === 'MARINASI' && product.id_produk_sumber) {
        const srcRes = await db.query(
          'SELECT status, stok_kg FROM produk WHERE id_produk = $1 LIMIT 1',
          [product.id_produk_sumber]
        );
        const sumber = srcRes.rows[0];
        tersedia = Boolean(
          sumber && sumber.status === 'AKTIF' && Number(sumber.stok_kg) > 0
        );
      } else {
        tersedia =
          product.status === 'AKTIF' && Number(product.stok_kg) > 0;
      }

      const { stok_kg: _hidden, ...publicProduct } = product;
      publicProduct.availability = tersedia ? 'tersedia' : 'habis';
      data.push(publicProduct);
    }

    return res.json({
      success: true,
      message: 'Data produk berhasil diambil.',
      data,
    });
  });

  // GET /api/admin/products
  router.get('/admin/products', authAdmin, async (_req, res) => {
    const { rows } = await db.query(
      'SELECT * FROM produk ORDER BY dibuat_pada DESC'
    );
    return res.json({
      success: true,
      data: rows,
    });
  });

  // POST /api/admin/products
  router.post('/admin/products', authAdmin, async (req, res) => {
    const body = req.body || {};
    const nama = normalizeInput(body.nama);
    const kategori = normalizeInput(body.kategori);
    const varian = normalizeInput(body.varian);
    const hargaPerKg = normalizeInput(body.harga_per_kg);
    const stokKg = normalizeInput(body.stok_kg);
    const fotoUrl = normalizeInput(body.foto_url);
    const deskripsi = normalizeInput(body.deskripsi);
    const status = normalizeInput(body.status);
    const lamaPoHari = normalizeInput(body.lama_po_hari);
    const idProdukSumber = normalizeInput(body.id_produk_sumber);

    const errors = {};
    if (isBlank(nama) || typeof nama !== 'string' || nama.length > 100) {
      addError(errors, 'nama', 'Nama produk wajib diisi (maks 100 karakter).');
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
    if (
      isBlank(fotoUrl) ||
      typeof fotoUrl !== 'string' ||
      fotoUrl.length > 255
    ) {
      addError(errors, 'foto_url', 'Foto URL wajib diisi (maks 255 karakter).');
    }
    if (isBlank(deskripsi) || typeof deskripsi !== 'string') {
      addError(errors, 'deskripsi', 'Deskripsi wajib diisi.');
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

    const inserted = await db.query(
      `INSERT INTO produk
         (nama, kategori, varian, harga_per_kg, stok_kg, foto_url,
          deskripsi, status, lama_po_hari, id_produk_sumber)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        nama,
        kategori,
        varian,
        Number(hargaPerKg),
        finalStokKg,
        fotoUrl,
        deskripsi,
        status,
        Number(lamaPoHari),
        finalSumberId,
      ]
    );

    return res.status(201).json({
      success: true,
      message: 'Produk berhasil ditambahkan.',
      data: inserted.rows[0],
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
      const v = normalizeInput(body.foto_url);
      if (isBlank(v) || typeof v !== 'string' || v.length > 255) {
        addError(errors, 'foto_url', 'Foto URL wajib diisi (maks 255 karakter).');
      } else validated.foto_url = v;
    }
    if (has('deskripsi')) {
      const v = normalizeInput(body.deskripsi);
      if (isBlank(v) || typeof v !== 'string') {
        addError(errors, 'deskripsi', 'Deskripsi wajib diisi.');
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
    throwIfErrors(errors);

    const varian = validated.varian ?? product.varian;

    if (varian === 'MARINASI') {
      const sumberId = validated.id_produk_sumber ?? product.id_produk_sumber;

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
      validated.id_produk_sumber = null;
    }

    const keys = Object.keys(validated);
    const sets = keys.map((k, i) => `${k} = $${i + 1}`);
    sets.push('diperbarui_pada = NOW()');
    const values = keys.map((k) => validated[k]);
    values.push(product.id_produk);

    const updated = await db.query(
      `UPDATE produk SET ${sets.join(', ')}
       WHERE id_produk = $${values.length}
       RETURNING *`,
      values
    );

    return res.json({
      success: true,
      message: 'Produk berhasil diperbarui.',
      data: updated.rows[0],
    });
  });

  // DELETE /api/admin/products/:product
  router.delete('/admin/products/:product', authAdmin, async (req, res) => {
    const id = req.params.product;
    if (!/^\d+$/.test(id)) {
      return res.status(404).json({ message: 'Produk tidak ditemukan.' });
    }

    const updated = await db.query(
      `UPDATE produk
       SET status = 'HABIS', diperbarui_pada = NOW()
       WHERE id_produk = $1
       RETURNING *`,
      [Number(id)]
    );

    if (!updated.rows[0]) {
      return res.status(404).json({ message: 'Produk tidak ditemukan.' });
    }

    return res.json({
      success: true,
      message: 'Produk berhasil dinonaktifkan.',
      data: updated.rows[0],
    });
  });

  return router;
}
