import { loadServerConfig } from './config.js';
import db from './db.js';
import { createApp } from './app.js';
import { releaseExpiredOrders } from './domain/stock.js';
import { purgeInactiveCustomers } from './routes/customerAuth.js';

const config = loadServerConfig();
const app = createApp(db, config);

const server = app.listen(config.port, config.host, () => {
  console.log(`ratna-farm-be listening on ${config.host}:${config.port}`);
});

const sweepTimer = setInterval(() => {
  releaseExpiredOrders(db).catch((err) =>
    console.error('Expiry sweep failed:', err)
  );
}, 60_000);
sweepTimer.unref();

const runCustomerPurge = () =>
  purgeInactiveCustomers(db).catch((err) =>
    console.error('Inactive customer purge failed:', err)
  );
runCustomerPurge();
const purgeTimer = setInterval(runCustomerPurge, 24 * 60 * 60 * 1000);
purgeTimer.unref();

async function shutdown() {
  clearInterval(sweepTimer);
  clearInterval(purgeTimer);
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
