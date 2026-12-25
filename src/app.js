import express from 'express';
import multer from 'multer';
import { createAuthAdmin } from './middleware/auth.js';
import { createAuthRouter } from './routes/auth.js';
import { createProductsRouter } from './routes/products.js';
import { createCartRouter } from './routes/cart.js';
import { createCheckoutRouter } from './routes/checkout.js';
import { createPaymentsRouter } from './routes/payments.js';
import { HttpError } from './validate.js';

export function createApp(db, options = {}) {
  const app = express();
  app.disable('x-powered-by');

  const corsOrigin = process.env.CORS_ORIGIN || '*';
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-Cart-Session'
    );
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false }));

  app.get('/up', (_req, res) => res.json({ ok: true }));

  const authAdmin = createAuthAdmin(db);
  const api = express.Router();
  api.use(createAuthRouter(db, authAdmin));
  api.use(createProductsRouter(db, authAdmin));
  api.use(createCartRouter(db));
  api.use(createCheckoutRouter(db));
  api.use(createPaymentsRouter(db, options.storageDir));
  app.use('/api', api);

  app.use('/api', (_req, res) => {
    res.status(404).json({ message: 'Endpoint tidak ditemukan.' });
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json(err.payload);
    }
    if (err instanceof multer.MulterError) {
      const msg =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'Ukuran file maksimal 5MB.'
          : err.message;
      return res.status(422).json({
        message: msg,
        errors: { bukti_pembayaran: [msg] },
      });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ message: 'JSON tidak valid.' });
    }
    console.error(err);
    return res.status(500).json({ message: 'Terjadi kesalahan pada server.' });
  });

  return app;
}
