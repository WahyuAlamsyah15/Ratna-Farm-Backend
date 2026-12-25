import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

try {
  process.loadEnvFile();
} catch {
  // .env opsional (di Docker env datang dari container)
}

const { default: db } = await import('../src/db.js');

const dir = path.dirname(fileURLToPath(import.meta.url));

async function run() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const applied = new Set(
    (await db.query('SELECT filename FROM schema_migrations')).rows.map(
      (r) => r.filename
    )
  );

  const files = (await fs.readdir(dir))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await fs.readFile(path.join(dir, file), 'utf8');
    await db.withTransaction(async (client) => {
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (filename) VALUES ($1)',
        [file]
      );
    });
    console.log(`Migrated: ${file}`);
  }

  await db.close();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
