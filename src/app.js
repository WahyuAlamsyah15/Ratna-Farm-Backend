import express from 'express';
import {
  createAuthAdmin,
  createAuthCustomer,
  createOptionalCustomer,
} from './middleware/auth.js';
import { createAuthRouter } from './routes/auth.js';
import { createCustomerAuthRouter } from './routes/customerAuth.js';
import { createProductsRouter } from './routes/products.js';
import { createCartRouter } from './routes/cart.js';
import { createCheckoutRouter } from './routes/checkout.js';
import { createPaymentsRouter } from './routes/payments.js';
import { createAdminOrdersRouter } from './routes/adminOrders.js';
import { createChatbotRouter } from './routes/chatbot.js';
import { SWAGGER_UI_HTML, createOpenApiSpec } from './openapi.js';
import { HttpError } from './validate.js';

export function createApp(db, options = {}) {
  for (const key of [
    'corsOrigin',
    'timezone',
    'tokenTtlHours',
    'paymentExpireMinutes',
    'shipping',
  ]) {
    if (!options[key]) {
      throw new Error(`Missing required option: ${key}`);
    }
  }

  const app = express();
  app.disable('x-powered-by');
  if (options.trustProxy) {
    app.set('trust proxy', options.trustProxy);
  }

  const corsOrigin = options.corsOrigin;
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
  app.get('/api/docs.json', (req, res) => {
    const serverUrl = `${req.protocol}://${req.get('host')}`;
    return res.json(createOpenApiSpec(serverUrl));
  });
  app.get('/api/docs', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(SWAGGER_UI_HTML);
  });

  const authAdmin = createAuthAdmin(db);
  const authCustomer = createAuthCustomer(db);
  const optionalCustomer = createOptionalCustomer(db);

  const api = express.Router();
  api.use(createAuthRouter(db, authAdmin, options));
  api.use(createCustomerAuthRouter(db, authCustomer, options));
  api.use(createProductsRouter(db, authAdmin, options));
  api.use(createCartRouter(db, optionalCustomer));
  api.use(createCheckoutRouter(db, options, optionalCustomer));
  api.use(createPaymentsRouter(db, options));
  api.use(createAdminOrdersRouter(db, authAdmin, options));
  api.use(createChatbotRouter(db, authAdmin, optionalCustomer, options));
  app.use('/api', api);

  app.use('/api', (_req, res) => {
    res.status(404).json({ message: 'Endpoint tidak ditemukan.' });
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json(err.payload);
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ message: 'JSON tidak valid.' });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({
        success: false,
        message: 'Ukuran file melebihi batas maksimal 3 MB.',
      });
    }
    console.error(err);
    return res.status(500).json({ message: 'Terjadi kesalahan pada server.' });
  });

  return app;
}
