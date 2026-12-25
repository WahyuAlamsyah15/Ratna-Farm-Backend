import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import {
  ValidationError,
  addError,
  isBlank,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.pdf']);
const ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/png',
  'application/pdf',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_EXT.has(ext) || !ALLOWED_MIME.has(file.mimetype)) {
      return cb(
        new ValidationError({
          bukti_pembayaran: ['Bukti pembayaran harus berupa jpg, jpeg, png, atau pdf.'],
        })
      );
    }
    return cb(null, true);
  },
});

export function createPaymentsRouter(
  db,
  storageDir = path.resolve('storage/app/private/bukti-pembayaran')
) {
  const router = Router();

  // POST /api/orders/:id_pesanan/payment-proof
  router.post(
    '/orders/:id_pesanan/payment-proof',
    upload.single('bukti_pembayaran'),
    async (req, res) => {
      const noKontak = normalizeInput((req.body || {}).no_kontak);
      const errors = {};
      if (isBlank(noKontak) || typeof noKontak !== 'string' || noKontak.length > 20) {
        addError(errors, 'no_kontak', 'Nomor kontak wajib diisi (maks 20 karakter).');
      }
      if (!req.file) {
        addError(errors, 'bukti_pembayaran', 'File bukti pembayaran wajib diunggah.');
      }
      throwIfErrors(errors);

      const orderRes = await db.query(
        `SELECT * FROM pesanan
         WHERE id_pesanan = $1 AND no_kontak = $2
         LIMIT 1`,
        [req.params.id_pesanan, noKontak]
      );
      const order = orderRes.rows[0];
      if (!order) {
        return res.status(404).json({
          success: false,
          message: 'Pesanan tidak ditemukan.',
        });
      }

      const payRes = await db.query(
        'SELECT * FROM pembayaran WHERE id_pesanan = $1 LIMIT 1',
        [order.id_pesanan]
      );
      const payment = payRes.rows[0];
      if (!payment) {
        return res.status(404).json({
          success: false,
          message: 'Data pembayaran tidak ditemukan.',
        });
      }

      if (payment.metode === 'TUNAI') {
        return res.status(422).json({
          success: false,
          message: 'Pembayaran tunai tidak memerlukan unggahan bukti.',
        });
      }

      if (payment.status_bayar !== 'BELUM_DIBAYAR') {
        return res.status(422).json({
          success: false,
          message:
            'Bukti pembayaran tidak dapat diunggah pada status pembayaran saat ini.',
        });
      }

      const ext = path.extname(req.file.originalname || '').toLowerCase();
      const filename = `${crypto.randomBytes(20).toString('hex')}${ext}`;
      await fs.mkdir(storageDir, { recursive: true });
      await fs.writeFile(path.join(storageDir, filename), req.file.buffer);
      const buktiRef = `bukti-pembayaran/${filename}`;

      const updated = await db.query(
        `UPDATE pembayaran
         SET bukti_ref = $1, status_bayar = 'MENUNGGU_VERIFIKASI', diperbarui_pada = NOW()
         WHERE id_pembayaran = $2
         RETURNING id_pembayaran, id_pesanan, metode, status_bayar`,
        [buktiRef, payment.id_pembayaran]
      );

      return res.json({
        success: true,
        message:
          'Bukti pembayaran berhasil diunggah dan menunggu verifikasi admin.',
        data: updated.rows[0],
      });
    }
  );

  return router;
}
