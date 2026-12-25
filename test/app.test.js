import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';

function createFakeDb() {
  const adminHash = bcrypt.hashSync('secret123', 4).replace(/^\$2[ab]\$/, '$2y$');
  const state = {
    nextTokenId: 1,
    nextProductId: 3,
    nextCartId: 1,
    nextItemId: 1,
    nextPaymentId: 1,
    tokens: [],
    admins: [
      {
        id_admin: 1,
        nama: 'Admin Utama',
        username: 'admin',
        password_hash: adminHash,
        peran: 'admin',
        dibuat_pada: '2026-12-01T00:00:00Z',
        diperbarui_pada: '2026-12-01T00:00:00Z',
      },
    ],
    produk: [
      {
        id_produk: 1,
        nama: 'Ayam Segar',
        kategori: 'Ayam',
        varian: 'SEGAR',
        harga_per_kg: '40000.00',
        stok_kg: '5.00',
        foto_url: '/img/segar.jpg',
        deskripsi: 'Segar',
        status: 'AKTIF',
        lama_po_hari: 0,
        id_produk_sumber: null,
        dibuat_pada: '2026-12-01T00:00:00Z',
        diperbarui_pada: '2026-12-01T00:00:00Z',
      },
      {
        id_produk: 2,
        nama: 'Ayam Marinasi',
        kategori: 'Ayam',
        varian: 'MARINASI',
        harga_per_kg: '45000.00',
        stok_kg: null,
        foto_url: '/img/marinasi.jpg',
        deskripsi: 'Marinasi',
        status: 'AKTIF',
        lama_po_hari: 1,
        id_produk_sumber: 1,
        dibuat_pada: '2026-12-02T00:00:00Z',
        diperbarui_pada: '2026-12-02T00:00:00Z',
      },
    ],
    keranjang: [],
    item_keranjang: [],
    pesanan: [],
    alamat_pengiriman: [],
    detail_pesanan: [],
    pembayaran: [],
    riwayat_status_pesanan: [],
  };

  async function query(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (q.startsWith('SELECT * FROM admin WHERE username')) {
      return { rows: state.admins.filter((a) => a.username === params[0]) };
    }
    if (q.startsWith('SELECT id_admin, nama, username, peran')) {
      return { rows: state.admins.filter((a) => a.id_admin === Number(params[0])) };
    }
    if (q.startsWith('INSERT INTO personal_access_tokens')) {
      const id = state.nextTokenId++;
      state.tokens.push({
        id,
        tokenable_type: params[0],
        tokenable_id: params[1],
        name: params[2],
        token: params[3],
        abilities: params[4],
        expires_at: null,
      });
      return { rows: [{ id }] };
    }
    if (q.startsWith('SELECT id, tokenable_type, tokenable_id, expires_at FROM personal_access_tokens')) {
      const rows =
        params.length === 2
          ? state.tokens.filter(
              (t) => t.id === Number(params[0]) && t.token === params[1]
            )
          : state.tokens.filter((t) => t.token === params[0]);
      return { rows };
    }
    if (q.startsWith('UPDATE personal_access_tokens')) {
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM personal_access_tokens')) {
      state.tokens = state.tokens.filter((t) => t.id !== Number(params[0]));
      return { rows: [] };
    }

    if (q.startsWith('SELECT id_produk, nama, kategori, varian, harga_per_kg, stok_kg')) {
      return {
        rows: state.produk
          .filter((p) => p.status === 'AKTIF')
          .map((p) => ({ ...p })),
      };
    }
    if (q.startsWith('SELECT * FROM produk ORDER BY dibuat_pada DESC')) {
      return { rows: state.produk.map((p) => ({ ...p })) };
    }
    if (q.startsWith('SELECT status, stok_kg FROM produk WHERE id_produk')) {
      return { rows: state.produk.filter((p) => p.id_produk === Number(params[0])) };
    }
    if (q.startsWith('SELECT id_produk, varian FROM produk WHERE id_produk') ||
        q.startsWith('SELECT id_produk FROM produk WHERE id_produk') ||
        q.startsWith('SELECT * FROM produk WHERE id_produk = $1')) {
      return {
        rows: state.produk
          .filter((p) => p.id_produk === Number(params[0]))
          .map((p) => ({ ...p })),
      };
    }
    if (q.startsWith('SELECT * FROM produk WHERE id_produk = ANY')) {
      const ids = new Set(params[0].map(Number));
      return {
        rows: state.produk
          .filter((p) => ids.has(p.id_produk))
          .map((p) => ({ ...p })),
      };
    }
    if (q.startsWith('INSERT INTO produk')) {
      const row = {
        id_produk: state.nextProductId++,
        nama: params[0],
        kategori: params[1],
        varian: params[2],
        harga_per_kg: Number(params[3]).toFixed(2),
        stok_kg: params[4] === null ? null : Number(params[4]).toFixed(2),
        foto_url: params[5],
        deskripsi: params[6],
        status: params[7],
        lama_po_hari: params[8],
        id_produk_sumber: params[9],
      };
      state.produk.push(row);
      return { rows: [{ ...row }] };
    }
    if (q.startsWith("UPDATE produk SET status = 'HABIS'")) {
      const p = state.produk.find((x) => x.id_produk === Number(params[0]));
      if (!p) return { rows: [] };
      p.status = 'HABIS';
      return { rows: [{ ...p }] };
    }
    if (q.startsWith('UPDATE produk SET stok_kg = $1')) {
      const p = state.produk.find((x) => x.id_produk === Number(params[1]));
      if (p) p.stok_kg = Number(params[0]).toFixed(2);
      return { rows: [] };
    }

    if (q.startsWith('SELECT * FROM keranjang WHERE session_id')) {
      return { rows: state.keranjang.filter((c) => c.session_id === params[0]) };
    }
    if (q.startsWith('INSERT INTO keranjang')) {
      const cart = { id_keranjang: state.nextCartId++, session_id: params[0] };
      state.keranjang.push(cart);
      return { rows: [cart] };
    }
    if (q.includes('FROM item_keranjang ik JOIN produk p')) {
      const rows = state.item_keranjang
        .filter(
          (i) =>
            i.id_keranjang === Number(params[0]) &&
            (params.length < 2 || i.id_item === Number(params[1]))
        )
        .map((i) => ({
          ...state.produk.find((p) => p.id_produk === i.id_produk),
          ...i,
        }));
      return { rows };
    }
    if (q.startsWith('SELECT * FROM item_keranjang WHERE id_keranjang')) {
      return {
        rows: state.item_keranjang.filter(
          (i) => i.id_keranjang === Number(params[0]) && i.id_produk === Number(params[1])
        ),
      };
    }
    if (q.startsWith('INSERT INTO item_keranjang')) {
      const item = {
        id_item: state.nextItemId++,
        id_keranjang: Number(params[0]),
        id_produk: Number(params[1]),
        jumlah_kg: Number(params[2]).toFixed(2),
      };
      state.item_keranjang.push(item);
      return { rows: [item] };
    }
    if (q.startsWith('UPDATE item_keranjang')) {
      const item = state.item_keranjang.find((i) => i.id_item === Number(params[1]));
      if (item) item.jumlah_kg = Number(params[0]).toFixed(2);
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM item_keranjang WHERE id_keranjang = $1 AND id_item')) {
      const idx = state.item_keranjang.findIndex(
        (i) => i.id_keranjang === Number(params[0]) && i.id_item === Number(params[1])
      );
      if (idx === -1) return { rows: [] };
      const [removed] = state.item_keranjang.splice(idx, 1);
      return { rows: [{ id_item: removed.id_item }] };
    }
    if (q.startsWith('DELETE FROM item_keranjang WHERE id_keranjang = $1')) {
      state.item_keranjang = state.item_keranjang.filter(
        (i) => i.id_keranjang !== Number(params[0])
      );
      return { rows: [] };
    }

    if (q.startsWith('SELECT 1 FROM pesanan WHERE id_pesanan')) {
      return { rows: state.pesanan.filter((o) => o.id_pesanan === params[0]) };
    }
    if (q.startsWith('SELECT * FROM pesanan WHERE id_pesanan')) {
      return {
        rows: state.pesanan.filter(
          (o) => o.id_pesanan === params[0] && o.no_kontak === params[1]
        ),
      };
    }
    if (q.startsWith('INSERT INTO pesanan')) {
      const order = {
        id_pesanan: params[0],
        tanggal: params[1],
        nama_penerima: params[2],
        no_kontak: params[3],
        metode_terima: params[4],
        total: params[5],
        status_pesanan: 'BARU',
        is_preorder: params[6],
        estimasi_siap: null,
      };
      state.pesanan.push(order);
      return { rows: [order] };
    }
    if (q.startsWith('INSERT INTO alamat_pengiriman')) {
      state.alamat_pengiriman.push(params);
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO detail_pesanan')) {
      state.detail_pesanan.push(params);
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO pembayaran')) {
      const p = {
        id_pembayaran: state.nextPaymentId++,
        id_pesanan: params[0],
        metode: params[1],
        jumlah: params[2],
        status_bayar: 'BELUM_DIBAYAR',
        bukti_ref: null,
      };
      state.pembayaran.push(p);
      return { rows: [p] };
    }
    if (q.startsWith('SELECT * FROM pembayaran WHERE id_pesanan')) {
      return { rows: state.pembayaran.filter((p) => p.id_pesanan === params[0]) };
    }
    if (q.startsWith('UPDATE pembayaran SET bukti_ref')) {
      const p = state.pembayaran.find((x) => x.id_pembayaran === Number(params[1]));
      p.bukti_ref = params[0];
      p.status_bayar = 'MENUNGGU_VERIFIKASI';
      return { rows: [{ ...p }] };
    }
    if (q.startsWith('INSERT INTO riwayat_status_pesanan')) {
      state.riwayat_status_pesanan.push(params);
      return { rows: [] };
    }

    throw new Error(`Unhandled fake query: ${q}`);
  }

  return {
    state,
    query,
    withTransaction: (fn) => fn({ query }),
  };
}

test('BE_V2 Express + Postgres migration parity', async (t) => {
  const db = createFakeDb();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf-proof-'));
  const app = createApp(db, { storageDir: tmpDir });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 1. SQL migration defines all 15 expected Postgres tables
  const sql = await fs.readFile(path.resolve('migrations/001_init.sql'), 'utf8');
  for (const tbl of [
    'personal_access_tokens',
    'pelanggan',
    'admin',
    'produk',
    'keranjang',
    'pesanan',
    'item_keranjang',
    'detail_pesanan',
    'pembayaran',
    'alamat_pengiriman',
    'riwayat_status_pesanan',
    'basis_pengetahuan',
    'percakapan',
    'pesan_chat',
    'alert_admin',
  ]) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${tbl}\\b`));
  }

  // 2. Health check
  const up = await fetch(`${base}/up`);
  assert.equal(up.status, 200);
  assert.deepEqual(await up.json(), { ok: true });

  // 3. Login with Laravel $2y$ bcrypt hash + /user + /logout
  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'secret123' }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.equal(loginBody.success, true);
  assert.equal(loginBody.data.user.password_hash, undefined);
  const token = loginBody.data.token;

  const userRes = await fetch(`${base}/api/user`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(userRes.status, 200);
  assert.equal((await userRes.json()).username, 'admin');

  // 4. Public catalog hides stok_kg and sets availability
  const prodRes = await fetch(`${base}/api/products`);
  const prodBody = await prodRes.json();
  assert.equal(prodBody.data.length, 2);
  assert.equal(prodBody.data[0].stok_kg, undefined);
  assert.equal(prodBody.data[1].availability, 'tersedia');

  // 5. Cart combined fresh + marinated stock & checkout transaction
  const addFresh = await fetch(`${base}/api/cart`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id_produk: 1, jumlah_kg: 3 }),
  });
  assert.equal(addFresh.status, 200);
  const freshBody = await addFresh.json();
  const sessionId = freshBody.cart_session_id;

  const overStock = await fetch(`${base}/api/cart`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Cart-Session': sessionId,
    },
    body: JSON.stringify({ id_produk: 2, jumlah_kg: 3 }),
  });
  assert.equal(overStock.status, 422);

  const addMarinated = await fetch(`${base}/api/cart`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Cart-Session': sessionId,
    },
    body: JSON.stringify({ id_produk: 2, jumlah_kg: 2 }),
  });
  assert.equal(addMarinated.status, 200);
  assert.equal((await addMarinated.json()).subtotal, 210000);

  const checkoutRes = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Cart-Session': sessionId,
    },
    body: JSON.stringify({
      nama_penerima: 'Budi',
      no_kontak: '08123456789',
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
    }),
  });
  assert.equal(checkoutRes.status, 201);
  const checkoutBody = await checkoutRes.json();
  assert.equal(checkoutBody.data.total, 210000);
  assert.equal(checkoutBody.data.is_preorder, true);
  assert.equal(db.state.produk[0].stok_kg, '0.00');
  assert.equal(db.state.item_keranjang.length, 0);

  // 6. Payment proof upload
  const form = new FormData();
  form.append('no_kontak', '08123456789');
  form.append(
    'bukti_pembayaran',
    new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }),
    'bukti.png'
  );
  const proofRes = await fetch(
    `${base}/api/orders/${checkoutBody.data.id_pesanan}/payment-proof`,
    { method: 'POST', body: form }
  );
  assert.equal(proofRes.status, 200);
  assert.equal((await proofRes.json()).data.status_bayar, 'MENUNGGU_VERIFIKASI');

  // 7. Logout revokes token
  const logoutRes = await fetch(`${base}/api/logout`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(logoutRes.status, 200);
  const afterLogout = await fetch(`${base}/api/user`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(afterLogout.status, 401);
});
