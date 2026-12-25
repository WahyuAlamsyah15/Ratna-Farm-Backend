try {
  process.loadEnvFile();
} catch {
  // .env opsional saat berjalan di Docker
}

const { default: db } = await import('./db.js');
const { createApp } = await import('./app.js');

const port = Number(process.env.PORT || 8000);
const app = createApp(db);

const server = app.listen(port, '0.0.0.0', () => {
  console.log(`ratna-farm-be listening on :${port}`);
});

async function shutdown() {
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
