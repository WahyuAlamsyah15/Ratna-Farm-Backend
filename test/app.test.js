import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { releaseExpiredOrders } from '../src/domain/stock.js';
import { purgeInactiveCustomers } from '../src/routes/customerAuth.js';

const TEST_CONFIG = {
  corsOrigin: 'http://localhost:5173',
  timezone: 'Asia/Jakarta',
  tokenTtlHours: 24,
  paymentExpireMinutes: 30,
  midtransServerKey: 'SB-Mid-server-test-key',
  midtransApiUrl: '',
  mapboxToken: '',
  shipping: {
    farmLat: -6.29,
    farmLng: 106.96,
    gratisKm: 4,
    batasMotorKg: 5,
    tarifMotor: 2000,
    tarifMobil: 3000,
    jabodetabek: {
      latMin: -6.85,
      latMax: -5.95,
      lngMin: 106.3,
      lngMax: 107.25,
    },
  },
};

async function requestCheckoutOtp(base, sentWa, { nama = 'Tamu', phone, ip } = {}) {
  const before = sentWa.length;
  const headers = { 'Content-Type': 'application/json' };
  if (ip) headers['X-Forwarded-For'] = ip;
  const res = await fetch(`${base}/api/checkout/otp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ nama_penerima: nama, no_kontak: phone }),
  });
  if (res.status !== 200) return { res, otp: null };
  const msg = sentWa.slice(before).find((m) => m.text.includes('Kode OTP Verifikasi Pesanan'));
  const match = msg?.text.match(/\*(\d{6})\*/);
  return { res, otp: match ? match[1] : null };
}

function createFakeDb() {
  const adminHash = bcrypt.hashSync('secret123', 4).replace(/^\$2[ab]\$/, '$2y$');
  const state = {
    nextTokenId: 1,
    nextCustomerId: 1,
    nextProductId: 3,
    nextPaketId: 2,
    nextCartId: 1,
    nextItemId: 1,
    nextPaymentId: 1,
    nextDetailId: 1,
    nextFaqId: 1,
    nextConvId: 1,
    nextMsgId: 1,
    nextAlertId: 1,
    tokens: [],
    pelanggan: [],
    admins: [
      {
        id_admin: 1,
        nama: 'CEO Ratna Farm',
        username: 'ceo',
        password_hash: adminHash,
        peran: 'CEO',
        dibuat_pada: '2026-12-01T00:00:00Z',
        diperbarui_pada: '2026-12-01T00:00:00Z',
      },
    ],
    produk: [
      {
        id_produk: 1,
        slug: 'nila-merah-fresh',
        nama: 'Ikan Nila Merah Fresh',
        kategori: 'fresh',
        varian: 'SEGAR',
        harga_per_kg: '35000.00',
        stok_kg: '50.00',
        foto_url: '',
        deskripsi: 'Segar',
        status: 'AKTIF',
        label: 'Paling Laris',
        lama_po_hari: 0,
        id_produk_sumber: null,
        dibuat_pada: '2026-12-01T00:00:00Z',
        diperbarui_pada: '2026-12-01T00:00:00Z',
      },
      {
        id_produk: 2,
        slug: 'nila-marinasi-original',
        nama: 'Ikan Nila Marinasi Original',
        kategori: 'marinasi',
        varian: 'MARINASI',
        harga_per_kg: '45000.00',
        stok_kg: null,
        foto_url: '',
        deskripsi: 'Marinasi',
        status: 'AKTIF',
        label: null,
        lama_po_hari: 1,
        id_produk_sumber: 1,
        dibuat_pada: '2026-12-02T00:00:00Z',
        diperbarui_pada: '2026-12-02T00:00:00Z',
      },
    ],
    paket_harga: [
      {
        id_paket: 1,
        id_produk: 1,
        jenis: 'GROSIR',
        berat_kg: '20.00',
        harga_paket: '660000.00',
      },
    ],
    keranjang: [],
    item_keranjang: [],
    pesanan: [],
    alamat_pengiriman: [],
    detail_pesanan: [],
    pembayaran: [],
    riwayat_status_pesanan: [],
    basis_pengetahuan: [],
    percakapan: [],
    pesan_chat: [],
    alert_admin: [],
    ip_terblokir: [],
  };

  function joinSource(p) {
    const s = p.id_produk_sumber
      ? state.produk.find((x) => x.id_produk === Number(p.id_produk_sumber))
      : null;
    return {
      ...p,
      sumber_varian: s?.varian ?? null,
      sumber_status: s?.status ?? null,
      sumber_stok_kg: s?.stok_kg ?? null,
    };
  }

  async function query(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (/\bDISTINCT\b/i.test(q) && /\bFOR UPDATE\b/i.test(q)) {
      throw new Error('FOR UPDATE is not allowed with DISTINCT clause');
    }

    // Admin & Customer auth
    if (q.startsWith('SELECT * FROM admin WHERE username')) {
      return { rows: state.admins.filter((a) => a.username === params[0]) };
    }
    if (q.startsWith('SELECT id_admin, nama, username, peran')) {
      return { rows: state.admins.filter((a) => a.id_admin === Number(params[0])) };
    }
    if (q.startsWith('SELECT 1 FROM pelanggan WHERE LOWER(email)')) {
      return { rows: state.pelanggan.filter((c) => c.email.toLowerCase() === params[0]) };
    }
    if (q.startsWith('SELECT * FROM pelanggan WHERE LOWER(email)')) {
      return { rows: state.pelanggan.filter((c) => c.email.toLowerCase() === params[0]) };
    }
    if (q.startsWith('SELECT id_pelanggan, nama, email, no_whatsapp')) {
      return {
        rows: state.pelanggan.filter((c) => c.id_pelanggan === Number(params[0])),
      };
    }
    if (q.startsWith('INSERT INTO pelanggan')) {
      if (state.pelanggan.some((c) => c.email.toLowerCase() === String(params[1]).toLowerCase())) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        throw err;
      }
      const nowIso = new Date().toISOString();
      const cust = {
        id_pelanggan: state.nextCustomerId++,
        nama: params[0],
        email: params[1],
        no_whatsapp: params[2],
        password_hash: params[3],
        terakhir_aktif_pada: nowIso,
        dibuat_pada: nowIso,
        diperbarui_pada: nowIso,
      };
      state.pelanggan.push(cust);
      return { rows: [cust] };
    }
    if (q.startsWith('UPDATE pelanggan SET terakhir_aktif_pada = NOW()')) {
      const c = state.pelanggan.find((x) => x.id_pelanggan === Number(params[0]));
      if (c) c.terakhir_aktif_pada = new Date().toISOString();
      return { rows: [] };
    }
    if (q.startsWith('UPDATE pelanggan SET password_hash = $1')) {
      const c = state.pelanggan.find((x) => x.id_pelanggan === Number(params[1]));
      if (c) {
        c.password_hash = params[0];
        c.terakhir_aktif_pada = new Date().toISOString();
        c.diperbarui_pada = c.terakhir_aktif_pada;
      }
      return { rows: [] };
    }
    if (q.startsWith('SELECT id_pelanggan FROM pelanggan WHERE terakhir_aktif_pada')) {
      const cutoff = Date.now() - Number(params[0]) * 24 * 60 * 60 * 1000;
      const rows = state.pelanggan
        .filter((c) => new Date(c.terakhir_aktif_pada).getTime() <= cutoff)
        .map((c) => ({ id_pelanggan: c.id_pelanggan }));
      return { rows };
    }
    if (q.startsWith('UPDATE pesanan SET id_pelanggan = NULL')) {
      const ids = new Set((params[0] || []).map(Number));
      for (const o of state.pesanan) {
        if (ids.has(Number(o.id_pelanggan))) o.id_pelanggan = null;
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE keranjang SET id_pelanggan = NULL')) {
      const ids = new Set((params[0] || []).map(Number));
      for (const k of state.keranjang) {
        if (ids.has(Number(k.id_pelanggan))) k.id_pelanggan = null;
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE percakapan SET id_pelanggan = NULL')) {
      const ids = new Set((params[0] || []).map(Number));
      for (const c of state.percakapan) {
        if (ids.has(Number(c.id_pelanggan))) c.id_pelanggan = null;
      }
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM pelanggan WHERE id_pelanggan = ANY')) {
      const ids = new Set((params[0] || []).map(Number));
      state.pelanggan = state.pelanggan.filter((c) => !ids.has(Number(c.id_pelanggan)));
      return { rows: [] };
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
        expires_at: params[5] ?? null,
      });
      return { rows: [{ id }] };
    }
    if (
      q.startsWith(
        'SELECT id, tokenable_type, tokenable_id, expires_at FROM personal_access_tokens'
      )
    ) {
      if (params.length === 2) {
        const bi = BigInt(String(params[0]));
        if (bi > 9223372036854775807n || bi < -9223372036854775808n) {
          const err = new Error('value is out of range for type bigint');
          err.code = '22003';
          throw err;
        }
      }
      const rows =
        params.length === 2
          ? state.tokens.filter(
              (t) => t.id === Number(params[0]) && t.token === params[1]
            )
          : state.tokens.filter((t) => t.token === params[0]);
      return { rows };
    }
    if (q.startsWith('UPDATE personal_access_tokens')) return { rows: [] };
    if (q.startsWith('DELETE FROM personal_access_tokens WHERE tokenable_type')) {
      const ids = Array.isArray(params[1])
        ? new Set(params[1].map(Number))
        : new Set([Number(params[1])]);
      state.tokens = state.tokens.filter(
        (t) => !(t.tokenable_type === params[0] && ids.has(Number(t.tokenable_id)))
      );
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM personal_access_tokens')) {
      state.tokens = state.tokens.filter((t) => t.id !== Number(params[0]));
      return { rows: [] };
    }

    // Products & paket_harga
    if (q.startsWith('SELECT id_paket, id_produk, jenis, berat_kg, harga_paket FROM paket_harga')) {
      if (q.includes('WHERE id_produk = ANY')) {
        const ids = new Set(params[0].map(Number));
        return { rows: state.paket_harga.filter((pk) => ids.has(pk.id_produk)) };
      }
      if (q.includes('WHERE id_paket = ANY')) {
        const ids = new Set(params[0].map(Number));
        return { rows: state.paket_harga.filter((pk) => ids.has(pk.id_paket)) };
      }
      return { rows: [...state.paket_harga] };
    }
    if (
      q.startsWith('SELECT id_paket, id_produk FROM paket_harga WHERE id_paket') ||
      q.startsWith('SELECT id_paket, id_produk, berat_kg FROM paket_harga WHERE id_paket')
    ) {
      return { rows: state.paket_harga.filter((pk) => pk.id_paket === Number(params[0])) };
    }
    if (q.startsWith('DELETE FROM paket_harga WHERE id_produk')) {
      if (q.includes('AND NOT (berat_kg = ANY')) {
        const keep = new Set((params[1] || []).map((w) => Number(w).toFixed(2)));
        state.paket_harga = state.paket_harga.filter(
          (pk) =>
            pk.id_produk !== Number(params[0]) || keep.has(Number(pk.berat_kg).toFixed(2))
        );
      } else {
        state.paket_harga = state.paket_harga.filter((pk) => pk.id_produk !== Number(params[0]));
      }
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO paket_harga')) {
      const pid = Number(params[0]);
      const beratStr = Number(params[2]).toFixed(2);
      const existing = q.includes('ON CONFLICT')
        ? state.paket_harga.find(
            (pk) => pk.id_produk === pid && Number(pk.berat_kg).toFixed(2) === beratStr
          )
        : null;
      if (existing) {
        existing.jenis = params[1];
        existing.harga_paket = Number(params[3]).toFixed(2);
        return { rows: [existing] };
      }
      const pk = {
        id_paket: state.nextPaketId++,
        id_produk: pid,
        jenis: params[1],
        berat_kg: beratStr,
        harga_paket: Number(params[3]).toFixed(2),
      };
      state.paket_harga.push(pk);
      return { rows: [pk] };
    }
    if (q.startsWith('SELECT p.id_produk, p.slug, p.nama')) {
      if (q.includes('WHERE p.id_produk = $1')) {
        if (Number(params[0]) > 2147483647) {
          const err = new Error('value is out of range for type integer');
          err.code = '22003';
          throw err;
        }
        return {
          rows: state.produk
            .filter((p) => p.id_produk === Number(params[0]) && p.status === 'AKTIF')
            .map(joinSource),
        };
      }
      if (q.includes('WHERE p.slug = $1')) {
        return {
          rows: state.produk
            .filter((p) => p.slug === params[0] && p.status === 'AKTIF')
            .map(joinSource),
        };
      }
      return {
        rows: state.produk.filter((p) => p.status === 'AKTIF').map(joinSource),
      };
    }
    if (q.startsWith('SELECT p.*, s.varian AS sumber_varian')) {
      if (q.includes('WHERE p.slug = $1')) {
        return { rows: state.produk.filter((p) => p.slug === params[0]).map(joinSource) };
      }
      return {
        rows: state.produk
          .filter((p) => p.id_produk === Number(params[0]))
          .map(joinSource),
      };
    }
    if (q.startsWith('SELECT 1 FROM produk WHERE id_produk_sumber')) {
      const onlyNonArchived = q.includes("status <> 'DIARSIPKAN'");
      return {
        rows: state.produk
          .filter(
            (p) =>
              p.id_produk_sumber === Number(params[0]) &&
              (!onlyNonArchived || p.status !== 'DIARSIPKAN')
          )
          .map(() => ({ '?column?': 1 })),
      };
    }
    if (q.startsWith('SELECT 1 FROM detail_pesanan WHERE id_produk')) {
      return {
        rows: state.detail_pesanan
          .filter((d) => d.id_produk === Number(params[0]))
          .map(() => ({ '?column?': 1 })),
      };
    }
    if (q.startsWith('SELECT id_produk, slug, id_produk_sumber FROM produk')) {
      const ids = new Set(params[0].map(Number));
      const slugs = new Set(params[1]);
      return {
        rows: state.produk.filter((p) => ids.has(p.id_produk) || slugs.has(p.slug)),
      };
    }
    if (q.startsWith('SELECT * FROM produk ORDER BY dibuat_pada DESC')) {
      return { rows: state.produk.map((p) => ({ ...p })) };
    }
    if (
      q.startsWith('SELECT id_produk, varian, status FROM produk WHERE id_produk') ||
      q.startsWith('SELECT id_produk, varian FROM produk WHERE id_produk') ||
      q.startsWith('SELECT id_produk FROM produk WHERE id_produk') ||
      q.startsWith('SELECT * FROM produk WHERE id_produk = $1')
    ) {
      return {
        rows: state.produk
          .filter((p) => p.id_produk === Number(params[0]))
          .map((p) => ({ ...p })),
      };
    }
    if (
      q.startsWith('SELECT * FROM produk WHERE id_produk = ANY') ||
      q.startsWith('SELECT id_produk, stok_kg FROM produk WHERE id_produk = ANY')
    ) {
      const ids = new Set(params[0].map(Number));
      return {
        rows: state.produk
          .filter((p) => ids.has(p.id_produk))
          .map((p) => ({ ...p })),
      };
    }
    if (q.startsWith('INSERT INTO produk')) {
      if (state.produk.some((x) => x.slug === params[0])) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        throw err;
      }
      const p = {
        id_produk: state.nextProductId++,
        slug: params[0],
        nama: params[1],
        kategori: params[2],
        varian: params[3],
        harga_per_kg: Number(params[4]).toFixed(2),
        stok_kg: params[5] == null ? null : Number(params[5]).toFixed(2),
        foto_url: params[6],
        deskripsi: params[7],
        status: params[8],
        label: params[9],
        lama_po_hari: params[10],
        id_produk_sumber: params[11],
        dibuat_pada: new Date().toISOString(),
        diperbarui_pada: new Date().toISOString(),
      };
      state.produk.push(p);
      return { rows: [p] };
    }
    if (q.startsWith('UPDATE produk SET stok_kg = $1')) {
      const p = state.produk.find((x) => x.id_produk === Number(params[1]));
      if (p) p.stok_kg = Number(params[0]).toFixed(2);
      return { rows: [] };
    }
    if (q.startsWith("UPDATE produk SET status = 'DIARSIPKAN'")) {
      const p = state.produk.find((x) => x.id_produk === Number(params[0]));
      if (p) p.status = 'DIARSIPKAN';
      return { rows: p ? [{ ...p }] : [] };
    }
    if (q.startsWith('UPDATE produk SET')) {
      const id = Number(params[params.length - 1]);
      const p = state.produk.find((x) => x.id_produk === id);
      if (p) {
        const setClause = q.slice('UPDATE produk SET '.length, q.indexOf(' WHERE '));
        for (const part of setClause.split(',')) {
          const m = part.trim().match(/^([a-z_]+)\s*=\s*\$(\d+)$/);
          if (m) p[m[1]] = params[Number(m[2]) - 1];
        }
      }
      return { rows: p ? [{ ...p }] : [] };
    }
    if (q.startsWith('DELETE FROM item_keranjang WHERE id_produk')) {
      state.item_keranjang = state.item_keranjang.filter(
        (x) => x.id_produk !== Number(params[0])
      );
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM produk WHERE id_produk')) {
      state.produk = state.produk.filter((x) => x.id_produk !== Number(params[0]));
      return { rows: [] };
    }

    // Orders & details
    if (q.startsWith('INSERT INTO keranjang')) {
      if (!state.keranjang.some((c) => c.session_id === params[0])) {
        state.keranjang.push({
          id_keranjang: state.nextCartId++,
          session_id: params[0],
          id_pelanggan: params[1] ?? null,
        });
      }
      return { rows: [] };
    }
    if (q.startsWith('SELECT * FROM keranjang WHERE session_id')) {
      return { rows: state.keranjang.filter((c) => c.session_id === params[0]) };
    }
    if (q.includes('FROM item_keranjang ik JOIN produk p')) {
      return {
        rows: state.item_keranjang
          .filter((i) => i.id_keranjang === Number(params[0]))
          .map((i) => {
            const p = joinSource(state.produk.find((x) => x.id_produk === i.id_produk));
            const pk = i.id_paket
              ? state.paket_harga.find((x) => x.id_paket === Number(i.id_paket))
              : null;
            return {
              ...p,
              ...i,
              paket_jenis: pk?.jenis ?? null,
              paket_berat_kg: pk?.berat_kg ?? null,
              paket_harga: pk?.harga_paket ?? null,
            };
          }),
      };
    }
    if (q.startsWith('INSERT INTO item_keranjang')) {
      const item = {
        id_item: state.nextItemId++,
        id_keranjang: Number(params[0]),
        id_produk: Number(params[1]),
        id_paket: params[2] ?? null,
        jumlah_kg: Number(params[3]).toFixed(2),
      };
      state.item_keranjang.push(item);
      return { rows: [item] };
    }
    if (q.startsWith('UPDATE item_keranjang SET jumlah_kg = $1, id_paket = $2')) {
      const it = state.item_keranjang.find((x) => x.id_item === Number(params[2]));
      if (it) {
        it.jumlah_kg = Number(params[0]).toFixed(2);
        it.id_paket = params[1] ?? null;
      }
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM item_keranjang WHERE id_keranjang')) {
      const before = state.item_keranjang.length;
      state.item_keranjang = state.item_keranjang.filter(
        (x) => !(x.id_keranjang === Number(params[0]) && x.id_item === Number(params[1]))
      );
      return { rows: state.item_keranjang.length < before ? [{ id_item: Number(params[1]) }] : [] };
    }
    if (q.startsWith('DELETE FROM item_keranjang WHERE id_item')) {
      state.item_keranjang = state.item_keranjang.filter((x) => x.id_item !== Number(params[0]));
      return { rows: [] };
    }

    if (q.startsWith('SELECT 1 FROM pesanan WHERE id_pesanan')) {
      return { rows: state.pesanan.filter((o) => o.id_pesanan === params[0]) };
    }
    if (q.startsWith('SELECT * FROM pesanan WHERE id_pesanan = $1')) {
      return { rows: state.pesanan.filter((o) => o.id_pesanan === params[0]) };
    }
    if (q.startsWith('SELECT * FROM pesanan WHERE id_pelanggan = $1')) {
      return {
        rows: state.pesanan.filter((o) => o.id_pelanggan === Number(params[0])),
      };
    }
    if (q.startsWith("SELECT * FROM pesanan WHERE status_pesanan <> 'DIBATALKAN'")) {
      const lookbackDays = params[0] != null ? Number(params[0]) : null;
      const cutoff = lookbackDays ? Date.now() - lookbackDays * 24 * 60 * 60 * 1000 : 0;
      return {
        rows: state.pesanan.filter(
          (o) =>
            o.status_pesanan !== 'DIBATALKAN' &&
            (!cutoff || new Date(o.tanggal).getTime() >= cutoff)
        ),
      };
    }
    if (q.startsWith('SELECT * FROM pesanan') && q.includes('ORDER BY tanggal DESC')) {
      let rows = [...state.pesanan].sort((a, b) =>
        String(b.tanggal).localeCompare(String(a.tanggal))
      );
      let idx = 0;
      if (q.includes('status_pesanan = $')) {
        const statusVal = params[idx++];
        rows = rows.filter((o) => o.status_pesanan === statusVal);
      }
      if (q.includes('SELECT pay.status_bayar FROM pembayaran pay')) {
        const bayarVal = params[idx++];
        rows = rows.filter((o) => {
          const latestPay = state.pembayaran
            .filter((p) => p.id_pesanan === o.id_pesanan)
            .sort((a, b) => b.id_pembayaran - a.id_pembayaran)[0];
          return (latestPay?.status_bayar ?? 'BELUM_DIBAYAR') === bayarVal;
        });
      }
      if (q.includes('id_pesanan ILIKE')) {
        const needle = String(params[idx++] || '').replace(/^%|%$/g, '').toLowerCase();
        rows = rows.filter(
          (o) =>
            o.id_pesanan.toLowerCase().includes(needle) ||
            o.nama_penerima.toLowerCase().includes(needle)
        );
      }
      const limit = params[idx] != null ? Number(params[idx]) : rows.length;
      return { rows: rows.slice(0, limit) };
    }
    if (q.startsWith('INSERT INTO pesanan')) {
      const order = {
        id_pesanan: params[0],
        id_pelanggan: params[1],
        tanggal: new Date().toISOString(),
        nama_penerima: params[2],
        no_kontak: params[3],
        catatan: params[4],
        metode_terima: params[5],
        jarak_km: params[6],
        biaya_ongkir: params[7],
        total: params[8],
        status_pesanan: 'BARU',
        is_preorder: params[9],
        estimasi_siap: null,
        ip_pemesan: params[10] ?? null,
      };
      state.pesanan.push(order);
      return { rows: [order] };
    }
    if (q.startsWith('UPDATE pesanan SET estimasi_siap')) {
      const o = state.pesanan.find((x) => x.id_pesanan === params[1]);
      if (o) o.estimasi_siap = params[0];
      return { rows: [] };
    }
    if (q.startsWith('SELECT p.id_pesanan FROM pesanan p')) {
      const now = Date.now();
      const rows = state.pesanan
        .filter((o) => {
          if (o.status_pesanan !== 'BARU') return false;
          const pays = state.pembayaran.filter((p) => p.id_pesanan === o.id_pesanan);
          const hasExpired = pays.some(
            (p) =>
              (p.status_bayar === 'BELUM_DIBAYAR' || p.status_bayar === 'GAGAL') &&
              p.kedaluwarsa_pada &&
              new Date(p.kedaluwarsa_pada).getTime() <= now
          );
          const hasPaidOrActive = pays.some(
            (p) =>
              p.status_bayar === 'TERBAYAR' ||
              ((p.status_bayar === 'BELUM_DIBAYAR' || p.status_bayar === 'GAGAL') &&
                p.kedaluwarsa_pada &&
                new Date(p.kedaluwarsa_pada).getTime() > now) ||
              (p.status_bayar === 'BELUM_DIBAYAR' &&
                typeof p.bukti_ref === 'string' &&
                p.bukti_ref.startsWith('/api/admin/uploads/bukti/'))
          );
          return hasExpired && !hasPaidOrActive;
        })
        .map((o) => ({ id_pesanan: o.id_pesanan }));
      return { rows };
    }
    if (q.startsWith("UPDATE pesanan SET status_pesanan = 'DIBATALKAN'")) {
      const ids = Array.isArray(params[0]) ? new Set(params[0]) : new Set([params[0]]);
      const updated = [];
      for (const o of state.pesanan) {
        if (ids.has(o.id_pesanan)) {
          o.status_pesanan = 'DIBATALKAN';
          updated.push(o);
        }
      }
      return { rows: updated };
    }
    if (q.startsWith('UPDATE pesanan SET status_pesanan = $1')) {
      const o = state.pesanan.find((x) => x.id_pesanan === params[1]);
      if (o) o.status_pesanan = params[0];
      return { rows: o ? [o] : [] };
    }
    if (q.startsWith('INSERT INTO alamat_pengiriman')) {
      state.alamat_pengiriman.push({
        id_pesanan: params[0],
        alamat_lengkap: params[1],
        kota_kabupaten: params[2],
        kode_pos: params[3],
        latitude: params[4],
        longitude: params[5],
      });
      return { rows: [] };
    }
    if (q.startsWith('SELECT * FROM alamat_pengiriman WHERE id_pesanan = ANY')) {
      const ids = new Set(params[0]);
      return { rows: state.alamat_pengiriman.filter((a) => ids.has(a.id_pesanan)) };
    }
    if (q.startsWith('SELECT * FROM alamat_pengiriman')) {
      return { rows: state.alamat_pengiriman.filter((a) => a.id_pesanan === params[0]) };
    }
    if (q.startsWith('INSERT INTO detail_pesanan')) {
      state.detail_pesanan.push({
        id_detail: state.nextDetailId++,
        id_pesanan: params[0],
        id_produk: params[1],
        id_paket: params[2],
        jumlah_kg: params[3],
        harga_satuan: params[4],
        subtotal: params[5],
      });
      return { rows: [] };
    }
    if (q.startsWith('SELECT dp.jumlah_kg, CASE WHEN pr.varian')) {
      const ids = new Set(params[0]);
      return {
        rows: state.detail_pesanan
          .filter((d) => ids.has(d.id_pesanan))
          .map((d) => {
            const pr = state.produk.find((x) => x.id_produk === d.id_produk);
            return {
              jumlah_kg: d.jumlah_kg,
              source_id: pr.varian === 'MARINASI' ? pr.id_produk_sumber : pr.id_produk,
            };
          }),
      };
    }
    if (q.startsWith('SELECT dp.jumlah_kg, dp.subtotal, p.nama')) {
      return {
        rows: state.detail_pesanan
          .filter((d) => d.id_pesanan === params[0])
          .map((d) => {
            const p = state.produk.find((x) => x.id_produk === d.id_produk);
            return { jumlah_kg: d.jumlah_kg, subtotal: d.subtotal, nama: p.nama };
          }),
      };
    }
    if (q.startsWith('SELECT dp.id_detail')) {
      const filterFn = q.includes('= ANY')
        ? (d) => params[0].includes(d.id_pesanan)
        : (d) => d.id_pesanan === params[0];
      return {
        rows: state.detail_pesanan.filter(filterFn).map((d) => {
          const p = state.produk.find((x) => x.id_produk === d.id_produk);
          return { ...d, slug: p.slug, nama: p.nama, varian: p.varian };
        }),
      };
    }
    if (q.startsWith('SELECT COALESCE(MAX(p.lama_po_hari)')) {
      return { rows: [{ max_po: 1 }] };
    }

    // Payments
    if (q.startsWith('INSERT INTO pembayaran')) {
      const isStaticOrRetry = q.includes("VALUES ($1, 'QRIS', $2, 'BELUM_DIBAYAR'");
      const pay = isStaticOrRetry
        ? {
            id_pembayaran: state.nextPaymentId++,
            id_pesanan: params[0],
            metode: 'QRIS',
            jumlah: params[1],
            status_bayar: 'BELUM_DIBAYAR',
            qris_url: params[2] ?? null,
            kedaluwarsa_pada: params[3] ?? null,
            waktu_bayar: null,
            bukti_ref: params[4] ?? null,
          }
        : {
            id_pembayaran: state.nextPaymentId++,
            id_pesanan: params[0],
            metode: params[1],
            jumlah: params[2],
            status_bayar: 'BELUM_DIBAYAR',
            qris_url: null,
            kedaluwarsa_pada: params[3],
            waktu_bayar: null,
            bukti_ref: null,
          };
      state.pembayaran.push(pay);
      return { rows: [pay] };
    }
    if (q.startsWith("SELECT 1 FROM pembayaran WHERE id_pesanan = $1 AND status_bayar = 'TERBAYAR'")) {
      return {
        rows: state.pembayaran.filter(
          (p) => p.id_pesanan === params[0] && p.status_bayar === 'TERBAYAR'
        ),
      };
    }
    if (q.startsWith('SELECT pay.id_pembayaran')) {
      const rows = state.pembayaran
        .filter((p) => p.id_pesanan === params[0])
        .sort((a, b) => b.id_pembayaran - a.id_pembayaran)
        .map((pay) => {
          const o = state.pesanan.find((x) => x.id_pesanan === pay.id_pesanan);
          return {
            ...pay,
            status_pesanan: o?.status_pesanan,
            is_preorder: o?.is_preorder,
            estimasi_siap: o?.estimasi_siap,
          };
        });
      return { rows: rows.slice(0, 1) };
    }
    if (q.includes('FROM pembayaran WHERE id_pesanan = ANY')) {
      const ids = new Set(params[0]);
      return {
        rows: state.pembayaran
          .filter((p) => ids.has(p.id_pesanan))
          .sort((a, b) => b.id_pembayaran - a.id_pembayaran),
      };
    }
    if (q.includes('FROM pembayaran WHERE id_pesanan')) {
      return {
        rows: state.pembayaran
          .filter((p) => p.id_pesanan === params[0])
          .sort((a, b) => b.id_pembayaran - a.id_pembayaran),
      };
    }
    if (q.startsWith('UPDATE pembayaran SET qris_url = $1, diperbarui_pada = NOW()')) {
      const p = state.pembayaran.find((x) => x.id_pembayaran === Number(params[1]));
      if (p) p.qris_url = params[0];
      return { rows: [] };
    }
    if (q.startsWith('UPDATE pembayaran SET bukti_ref = $1')) {
      const p = state.pembayaran.find((x) => x.id_pembayaran === Number(params[1]));
      if (p) p.bukti_ref = params[0];
      return { rows: [] };
    }
    if (q.startsWith("UPDATE pembayaran SET status_bayar = 'TERBAYAR'")) {
      const hasBukti = q.includes('bukti_ref = $2');
      const id = Number(hasBukti ? params[2] : params[1]);
      const p = state.pembayaran.find((x) => x.id_pembayaran === id);
      if (p) {
        p.status_bayar = 'TERBAYAR';
        p.waktu_bayar = params[0];
        if (hasBukti) p.bukti_ref = params[1];
      }
      return { rows: [] };
    }
    if (q.startsWith("UPDATE pembayaran SET status_bayar = 'DIKEMBALIKAN'")) {
      for (const p of state.pembayaran) {
        if (p.id_pesanan === params[0] && p.status_bayar === 'TERBAYAR') {
          p.status_bayar = 'DIKEMBALIKAN';
        }
      }
      return { rows: [] };
    }
    if (q.startsWith("UPDATE pembayaran SET status_bayar = 'GAGAL'")) {
      if (q.includes('WHERE id_pembayaran = $2')) {
        const p = state.pembayaran.find((x) => x.id_pembayaran === Number(params[1]));
        if (p) {
          p.status_bayar = 'GAGAL';
          const retryMs = new Date(params[0]).getTime();
          const prevMs = p.kedaluwarsa_pada ? new Date(p.kedaluwarsa_pada).getTime() : 0;
          p.kedaluwarsa_pada = new Date(Math.max(prevMs, retryMs)).toISOString();
        }
        return { rows: [] };
      }
      if (q.includes('WHERE id_pembayaran = $1')) {
        const p = state.pembayaran.find((x) => x.id_pembayaran === Number(params[0]));
        if (p) p.status_bayar = 'GAGAL';
        return { rows: [] };
      }
      const ids = Array.isArray(params[0]) ? new Set(params[0]) : new Set([params[0]]);
      for (const p of state.pembayaran) {
        if (ids.has(p.id_pesanan) && p.status_bayar === 'BELUM_DIBAYAR') {
          p.status_bayar = 'GAGAL';
        }
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE pembayaran SET status_bayar = $1')) {
      const p = state.pembayaran.find((x) => x.id_pembayaran === Number(params[1]));
      if (p) p.status_bayar = params[0];
      return { rows: [] };
    }

    // Riwayat
    if (q.startsWith('INSERT INTO riwayat_status_pesanan')) {
      state.riwayat_status_pesanan.push({
        id_pesanan: params[0],
        status_lama: q.includes("VALUES ($1, NULL, 'BARU'") ? null : params[1],
        status_baru: q.includes("VALUES ($1, NULL, 'BARU'")
          ? 'BARU'
          : q.includes("VALUES ($1, 'BARU', 'DIBATALKAN'")
            ? 'DIBATALKAN'
            : params[2],
        id_admin_pengubah: params.length >= 4 ? params[3] : null,
        waktu_ubah: new Date().toISOString(),
        catatan: params[params.length - 1] ?? null,
      });
      return { rows: [] };
    }
    if (q.includes('FROM riwayat_status_pesanan WHERE id_pesanan = ANY')) {
      const ids = new Set(params[0]);
      return {
        rows: state.riwayat_status_pesanan.filter((r) => ids.has(r.id_pesanan)),
      };
    }
    if (q.includes('FROM riwayat_status_pesanan WHERE id_pesanan')) {
      return {
        rows: state.riwayat_status_pesanan.filter((r) => r.id_pesanan === params[0]),
      };
    }

    // Chatbot, FAQ, Alerts
    if (q.startsWith('SELECT * FROM basis_pengetahuan') || q.startsWith('SELECT id_faq, pertanyaan')) {
      if (q.includes('WHERE aktif = TRUE')) {
        return { rows: state.basis_pengetahuan.filter((f) => f.aktif) };
      }
      if (q.includes('WHERE id_faq = $1')) {
        return { rows: state.basis_pengetahuan.filter((f) => f.id_faq === Number(params[0])) };
      }
      return { rows: [...state.basis_pengetahuan] };
    }
    if (q.startsWith('INSERT INTO basis_pengetahuan')) {
      const f = {
        id_faq: state.nextFaqId++,
        pertanyaan: params[0],
        kata_kunci: params[1],
        jawaban: params[2],
        aktif: params[3],
      };
      state.basis_pengetahuan.push(f);
      return { rows: [f] };
    }
    if (q.startsWith('INSERT INTO percakapan')) {
      const c = {
        id_percakapan: state.nextConvId++,
        id_pelanggan: params[0],
        kanal: params[1],
        id_pengirim: params[2],
        nama_calon_mitra: params[3],
        kontak: params[4],
        status: q.includes("'DITERUSKAN'") ? 'DITERUSKAN' : 'AKTIF',
      };
      state.percakapan.push(c);
      return { rows: [c] };
    }
    if (q.startsWith('SELECT 1 FROM pesanan WHERE REGEXP_REPLACE(no_kontak')) {
      const candidates = new Set(params[0] || []);
      const hitPesanan = state.pesanan.some((o) =>
        candidates.has(String(o.no_kontak || '').replace(/\D/g, ''))
      );
      return { rows: hitPesanan ? [{ '?column?': 1 }] : [] };
    }
    if (q.startsWith("SELECT 1 FROM percakapan WHERE kanal = 'WEBSITE'")) {
      const candidates = new Set(params[0] || []);
      const hit = state.percakapan.some(
        (c) =>
          c.kanal === 'WEBSITE' &&
          c.status === 'DITERUSKAN' &&
          candidates.has(String(c.kontak || '').replace(/\D/g, ''))
      );
      return { rows: hit ? [{ '?column?': 1 }] : [] };
    }
    if (q.startsWith('SELECT id_percakapan FROM percakapan WHERE id_percakapan')) {
      return {
        rows: state.percakapan.filter(
          (c) =>
            c.id_percakapan === Number(params[0]) &&
            c.kanal === 'WEBSITE' &&
            (c.id_pengirim === params[1] ||
              (params[2] != null && c.id_pelanggan === Number(params[2])))
        ),
      };
    }
    if (q.startsWith('UPDATE percakapan SET nama_calon_mitra')) {
      const c = state.percakapan.find(
        (x) =>
          x.id_percakapan === Number(params[3]) &&
          x.kanal === 'WEBSITE' &&
          (x.id_pengirim === params[4] ||
            (params[2] != null && x.id_pelanggan === Number(params[2])))
      );
      if (c) {
        c.nama_calon_mitra = params[0];
        c.kontak = params[1];
        c.status = 'DITERUSKAN';
      }
      return { rows: c ? [c] : [] };
    }
    if (q.startsWith("UPDATE percakapan SET status = 'SELESAI'")) {
      const c = state.percakapan.find((x) => x.id_percakapan === Number(params[0]));
      if (c) c.status = 'SELESAI';
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO pesan_chat')) {
      const m = {
        id_pesan: state.nextMsgId++,
        id_percakapan: Number(params[0]),
        isi: params[1],
        pengirim: q.includes("'CHATBOT'") ? 'CHATBOT' : 'CALON_MITRA',
        terjawab: params[2] ?? true,
        waktu_kirim: new Date().toISOString(),
      };
      state.pesan_chat.push(m);
      return { rows: [m] };
    }
    if (q.startsWith('INSERT INTO alert_admin')) {
      const a = {
        id_alert: state.nextAlertId++,
        id_percakapan: Number(params[0]),
        alasan: params[1],
        ringkasan: params[2],
        kontak_calon_mitra: params[3],
        waktu_kirim: new Date().toISOString(),
        status: 'TERKIRIM',
        id_admin_penindak: null,
      };
      state.alert_admin.push(a);
      return { rows: [a] };
    }
    if (q.startsWith('SELECT a.id_alert')) {
      return {
        rows: state.alert_admin.map((a) => {
          const c = state.percakapan.find((x) => x.id_percakapan === a.id_percakapan);
          return { ...a, nama_calon_mitra: c?.nama_calon_mitra, kanal: c?.kanal };
        }),
      };
    }
    if (q.startsWith('SELECT id_percakapan, pengirim, isi')) {
      const ids = new Set(params[0].map(Number));
      return {
        rows: state.pesan_chat
          .filter((m) => ids.has(m.id_percakapan))
          .map((m) => ({ ...m, waktu: m.waktu_kirim })),
      };
    }
    if (q.startsWith("UPDATE alert_admin SET status = 'DITINDAKLANJUTI'")) {
      const a = state.alert_admin.find((x) => x.id_alert === Number(params[1]));
      if (a) {
        a.status = 'DITINDAKLANJUTI';
        a.id_admin_penindak = params[0];
      }
      return { rows: a ? [a] : [] };
    }

    // Per-order IP history with product names for admin security page
    if (q.startsWith('SELECT p.id_pesanan, p.ip_pemesan AS ip,')) {
      const sorted = [...state.pesanan]
        .filter((o) => o.ip_pemesan)
        .sort((a, b) => String(b.tanggal).localeCompare(String(a.tanggal)))
        .slice(0, 300);
      const rows = sorted.map((o) => {
        const produkSet = new Set();
        for (const d of state.detail_pesanan) {
          if (d.id_pesanan !== o.id_pesanan) continue;
          const pr = state.produk.find((x) => x.id_produk === d.id_produk);
          if (pr?.nama) produkSet.add(pr.nama);
        }
        return {
          id_pesanan: o.id_pesanan,
          ip: o.ip_pemesan,
          nama_penerima: o.nama_penerima,
          no_kontak: o.no_kontak,
          tanggal: o.tanggal,
          status_pesanan: o.status_pesanan,
          total: o.total,
          produk: Array.from(produkSet),
        };
      });
      return { rows };
    }

    // Active unpaid orders per phone
    if (q.startsWith('SELECT COUNT(DISTINCT p.id_pesanan)::int AS total FROM pesanan p')) {
      const candidates = new Set(params[0] || []);
      const ids = new Set();
      for (const o of state.pesanan) {
        if (o.status_pesanan !== 'BARU') continue;
        const digits = String(o.no_kontak || '').replace(/\D/g, '');
        if (!candidates.has(digits)) continue;
        const hasUnpaid = state.pembayaran.some(
          (pay) => pay.id_pesanan === o.id_pesanan && pay.status_bayar === 'BELUM_DIBAYAR'
        );
        if (hasUnpaid) ids.add(o.id_pesanan);
      }
      return { rows: [{ total: ids.size }] };
    }

    // IP blocks (ip_terblokir)
    if (q.startsWith('SELECT ip, alasan, sumber, jumlah_anomali, diblokir_pada, berakhir_pada, id_admin FROM ip_terblokir')) {
      if (q.includes('WHERE ip = $1')) {
        return { rows: state.ip_terblokir.filter((r) => r.ip === params[0]) };
      }
      return {
        rows: [...state.ip_terblokir].sort((a, b) =>
          b.diblokir_pada.localeCompare(a.diblokir_pada)
        ),
      };
    }
    if (q.startsWith('INSERT INTO ip_terblokir')) {
      const nowIso = new Date().toISOString();
      const row = {
        ip: params[0],
        alasan: params[1],
        sumber: params[2],
        jumlah_anomali: Number(params[3] || 0),
        diblokir_pada: nowIso,
        berakhir_pada: params[4] ?? null,
        id_admin: params[5] ?? null,
      };
      const idx = state.ip_terblokir.findIndex((r) => r.ip === row.ip);
      if (idx >= 0) state.ip_terblokir[idx] = row;
      else state.ip_terblokir.push(row);
      return { rows: [row] };
    }
    if (q.startsWith('DELETE FROM ip_terblokir WHERE berakhir_pada IS NOT NULL')) {
      const now = Date.now();
      state.ip_terblokir = state.ip_terblokir.filter(
        (r) => !r.berakhir_pada || new Date(r.berakhir_pada).getTime() > now
      );
      return { rows: [] };
    }
    if (q.startsWith('DELETE FROM ip_terblokir WHERE ip = $1')) {
      const found = state.ip_terblokir.filter((r) => r.ip === params[0]);
      state.ip_terblokir = state.ip_terblokir.filter((r) => r.ip !== params[0]);
      return { rows: found.map((r) => ({ ip: r.ip })) };
    }

    throw new Error(`Unhandled fake query: ${q}`);
  }

  return {
    state,
    query,
    withTransaction: (fn) => fn({ query }),
  };
}

test('BE_V2 full diagram compliance flows', async (t) => {
  const db = createFakeDb();
  const sentWa = [];
  const app = createApp(db, {
    ...TEST_CONFIG,
    waAdminPhone: '6281500009999',
    waSender: async (msg) => sentWa.push(msg),
  });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  // 1. Constraint & FK migrations exist
  const sql2 = await fs.readFile(path.resolve('migrations/002_constraints.sql'), 'utf8');
  assert.match(sql2, /idx_paket_harga_produk_berat/);
  const sql4 = await fs.readFile(path.resolve('migrations/004_fk_and_indexes.sql'), 'utf8');
  assert.match(sql4, /detail_pesanan_id_paket_fkey/);
  assert.match(sql4, /ON DELETE SET NULL/);
  assert.match(sql4, /item_keranjang_id_paket_fkey/);
  assert.match(sql4, /ON DELETE CASCADE/);

  // 1b. Swagger UI & OpenAPI JSON spec are served cleanly
  const docsJsonRes = await fetch(`${base}/api/docs.json`);
  assert.equal(docsJsonRes.status, 200);
  const spec = await docsJsonRes.json();
  assert.equal(spec.openapi, '3.0.3');
  assert.equal(spec.servers[0].url, base);
  for (const p of [
    '/up',
    '/api/login',
    '/api/customer/register/otp',
    '/api/customer/forgot-password/reset',
    '/api/admin/products/upload',
    '/api/checkout',
    '/api/payments/webhook',
    '/api/chatbot/whatsapp/webhook',
  ]) {
    assert.ok(spec.paths[p], `Missing OpenAPI path: ${p}`);
  }
  const docsHtmlRes = await fetch(`${base}/api/docs`);
  assert.equal(docsHtmlRes.status, 200);
  const docsHtml = await docsHtmlRes.text();
  assert.match(docsHtml, /SwaggerUIBundle/);
  assert.match(docsHtml, /\/api\/docs\.json/);

  // 2. Admin login works for peran = 'CEO'
  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ceo', password: 'secret123' }),
  });
  assert.equal(loginRes.status, 200);
  const adminToken = (await loginRes.json()).data.token;

  const meAdmin = await fetch(`${base}/api/user`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(meAdmin.status, 200);
  assert.equal((await meAdmin.json()).peran, 'CEO');

  // 3. Public products include paket_harga & stok_tersedia_kg
  const prodRes = await fetch(`${base}/api/products`);
  assert.equal(prodRes.status, 200);
  const prods = (await prodRes.json()).data;
  assert.equal(prods[0].stok_tersedia_kg, 50);
  assert.equal(prods[0].paket_harga.length, 1);
  assert.equal(prods[0].paket_harga[0].harga_paket, 660000);

  // 4. DELETE product rejects source of MARINASI (422)
  const delSrc = await fetch(`${base}/api/admin/products/1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(delSrc.status, 422);

  // 5. Customer register via WhatsApp OTP (validates OTP, cooldown, wrong OTP, single-use) & login
  const regPayload = {
    nama: 'Budi',
    email: 'budi@example.com',
    no_whatsapp: '+628123456789',
    password: 'password123',
  };

  const regWithoutOtp = await fetch(`${base}/api/customer/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(regPayload),
  });
  assert.equal(regWithoutOtp.status, 422);

  const otpReq = await fetch(`${base}/api/customer/register/otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(regPayload),
  });
  assert.equal(otpReq.status, 200);
  const otpWaMsg = sentWa.find(
    (m) => m.number === '628123456789' && m.text.includes('Kode OTP Pendaftaran')
  );
  assert.ok(otpWaMsg);
  const otpMatch = otpWaMsg.text.match(/\*(\d{6})\*/);
  assert.ok(otpMatch);
  const validOtp = otpMatch[1];

  // Immediate resend hits 60s per-phone cooldown
  const otpCooldown = await fetch(`${base}/api/customer/register/otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(regPayload),
  });
  assert.equal(otpCooldown.status, 429);

  // Wrong OTP rejected
  const wrongOtp = validOtp === '000000' ? '111111' : '000000';
  const regBadOtp = await fetch(`${base}/api/customer/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...regPayload, otp: wrongOtp }),
  });
  assert.equal(regBadOtp.status, 422);

  const regRes = await fetch(`${base}/api/customer/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...regPayload, otp: validOtp }),
  });
  assert.equal(regRes.status, 201);

  // Reusing consumed OTP fails
  const regReuseOtp = await fetch(`${base}/api/customer/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...regPayload, otp: validOtp }),
  });
  assert.equal(regReuseOtp.status, 422);

  const custLogin = await fetch(`${base}/api/customer/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'budi@example.com', password: 'password123' }),
  });
  assert.equal(custLogin.status, 200);
  const custToken = (await custLogin.json()).data.token;

  // 6. Checkout rejects < 1kg, non-0.5 step, and invalid 5-digit kode_pos
  const badQty = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama_penerima: 'Budi',
      no_kontak: '+628123456789',
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1.3 }],
    }),
  });
  assert.equal(badQty.status, 422);

  const badZip = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama_penerima: 'Budi',
      no_kontak: '+628123456789',
      metode_terima: 'DIANTAR',
      alamat_lengkap: 'Jl. Melawai 5',
      kota_kabupaten: 'Jakarta Selatan',
      kode_pos: 'ABC',
      latitude: -6.2,
      longitude: 106.85,
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1 }],
    }),
  });
  assert.equal(badZip.status, 422);

  // 7. Authenticated checkout using grosir paket_harga (20 kg = 660000, NOT 700000)
  const checkoutRes = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${custToken}`,
    },
    body: JSON.stringify({
      nama_penerima: 'Budi',
      no_kontak: '+628123456789',
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [
        { slug: 'nila-merah-fresh', id_paket: 1, jumlah_kg: 20 },
        { slug: 'nila-marinasi-original', jumlah_kg: 1.5 },
      ],
    }),
  });
  assert.equal(checkoutRes.status, 201);
  const orderBody = (await checkoutRes.json()).data;
  assert.equal(orderBody.id_pelanggan, 1);
  assert.equal(orderBody.subtotal, 660000 + 67500);
  assert.equal(db.state.produk[0].stok_kg, '28.50');

  // 8. Customer order history returns authenticated order
  const histRes = await fetch(`${base}/api/customer/orders`, {
    headers: { Authorization: `Bearer ${custToken}` },
  });
  assert.equal(histRes.status, 200);
  assert.equal((await histRes.json()).data.length, 1);

  // 9. Midtrans GAGAL keeps order BARU (allows Bayar Ulang), then settlement marks TERBAYAR
  const gross = String(orderBody.total);
  const makeSig = (oid, code) =>
    crypto
      .createHash('sha512')
      .update(`${oid}${code}${gross}${TEST_CONFIG.midtransServerKey}`)
      .digest('hex');

  const failHook = await fetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      order_id: orderBody.id_pesanan,
      status_code: '202',
      gross_amount: gross,
      transaction_status: 'expire',
      signature_key: makeSig(orderBody.id_pesanan, '202'),
    }),
  });
  assert.equal(failHook.status, 200);
  assert.equal(db.state.pesanan[0].status_pesanan, 'BARU');

  // Admin cannot advance unpaid order
  const earlyProcess = await fetch(`${base}/api/admin/orders/${orderBody.id_pesanan}/status`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status_baru: 'DIPROSES' }),
  });
  assert.equal(earlyProcess.status, 422);

  // Retry settlement succeeds (order_id with -R2 suffix)
  const retryId = `${orderBody.id_pesanan}-R2`;
  const okHook = await fetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      order_id: retryId,
      status_code: '200',
      gross_amount: gross,
      transaction_status: 'settlement',
      transaction_id: 'mid-retry-1',
      signature_key: makeSig(retryId, '200'),
    }),
  });
  assert.equal(okHook.status, 200);
  assert.ok(db.state.pesanan[0].estimasi_siap);

  // 10. Admin advances status 1 step & reports count paid order
  const step1 = await fetch(`${base}/api/admin/orders/${orderBody.id_pesanan}/status`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status_baru: 'DIPROSES', catatan: 'Sedang disiapkan' }),
  });
  assert.equal(step1.status, 200);

  const reportRes = await fetch(`${base}/api/admin/reports?periode=harian`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(reportRes.status, 200);
  const report = (await reportRes.json()).data;
  assert.equal(report.jumlahPesanan, 1);
  assert.equal(report.totalPendapatan, 660000 + 67500);

  // 11. Unpaid order cancellation restores stock
  const { otp: otpSiti } = await requestCheckoutOtp(base, sentWa, {
    nama: 'Siti',
    phone: '+62811111111',
  });
  assert.ok(otpSiti);
  const c2 = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama_penerima: 'Siti',
      no_kontak: '+62811111111',
      otp: otpSiti,
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 3.5 }],
    }),
  });
  const o2 = (await c2.json()).data;
  assert.equal(db.state.produk[0].stok_kg, '25.00');

  const cancelRes = await fetch(`${base}/api/orders/${o2.id_pesanan}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Order-Contact': '+62811111111' },
    body: JSON.stringify({}),
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(db.state.produk[0].stok_kg, '28.50');

  // 12. Admin FAQ + Chatbot message + Escalate + Admin Alert follow-up
  const faqPost = await fetch(`${base}/api/admin/faq`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      pertanyaan: 'Minimal order kemitraan?',
      kata_kunci: 'minimal, moq, kemitraan',
      jawaban: 'Minimal order kemitraan 25 kg per kirim.',
      aktif: true,
    }),
  });
  assert.equal(faqPost.status, 201);

  const botHit = await fetch(`${base}/api/chatbot/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ isi: 'berapa moq kemitraan?' }),
  });
  const botHitData = (await botHit.json()).data;
  assert.equal(botHitData.terjawab, true);
  assert.match(botHitData.jawaban, /25 kg/);

  const badEsc = await fetch(`${base}/api/chatbot/escalate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama: 'Spam',
      kontak: '12345',
      ringkasan: 'Tes nomor salah',
      alasan: 'MINTA_DIHUBUNGI',
    }),
  });
  assert.equal(badEsc.status, 422);

  const longEsc = await fetch(`${base}/api/chatbot/escalate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama: 'Calon Mitra',
      kontak: '+628999888777',
      ringkasan: 'a'.repeat(1001),
      alasan: 'MINTA_DIHUBUNGI',
    }),
  });
  assert.equal(longEsc.status, 422);

  const escRes = await fetch(`${base}/api/chatbot/escalate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama: 'Calon Mitra',
      kontak: '+628999888777',
      ringkasan: 'Mau tanya kontrak pasokan 1 ton https://phish.test/x',
      alasan: 'MINTA_DIHUBUNGI',
    }),
  });
  assert.equal(escRes.status, 201);
  const escData = (await escRes.json()).data;
  assert.equal(escData.customer_wa_notified, true);
  assert.equal(escData.wa_notified, true);
  assert.ok(
    sentWa.some(
      (m) =>
        m.number === '628999888777' &&
        m.text.includes('Calon Mitra') &&
        m.text.includes('[tautan dihapus]') &&
        !m.text.includes('phish.test')
    )
  );
  assert.ok(
    sentWa.some((m) => m.number === '6281500009999' && m.text.includes('Calon Mitra'))
  );
  const alertId = escData.id_alert;

  const followRes = await fetch(`${base}/api/admin/alerts/${alertId}/follow-up`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(followRes.status, 200);
  assert.equal(db.state.alert_admin[0].status, 'DITINDAKLANJUTI');

  // 13. Cart edit supports changing id_paket (switch to grosir package) & jumlah_kg
  const addCart = await fetch(`${base}/api/cart`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'nila-merah-fresh', jumlah_kg: 2 }),
  });
  assert.equal(addCart.status, 200);
  const cartBody = await addCart.json();
  const cartSession = cartBody.cart_session_id;
  const cartItemId = cartBody.data[0].id_item;
  assert.equal(cartBody.subtotal, 70000);

  const editCart = await fetch(`${base}/api/cart/${cartItemId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Cart-Session': cartSession },
    body: JSON.stringify({ jumlah_kg: 20, id_paket: 1 }),
  });
  assert.equal(editCart.status, 200);
  const editedBody = await editCart.json();
  assert.equal(editedBody.data[0].id_paket, 1);
  assert.equal(editedBody.subtotal, 660000);

  // 14. WhatsApp automatic notifications were sent on Midtrans settlement & admin status update
  assert.ok(
    sentWa.some((m) => m.number === '628123456789' && m.text.includes('Pembayaran Diterima'))
  );
  assert.ok(
    sentWa.some((m) => m.number === '628123456789' && m.text.includes('Pesanan Sedang Diproses'))
  );

  // 15. Evolution API webhook: bot-initiated only, tracks valid/missing orders, FAQ, closing, per-sender rate limit
  const sendWaWebhook = (jid, text, { fromMe = false, pushName = 'Budi' } = {}) =>
    fetch(`${base}/api/chatbot/whatsapp/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'messages.upsert',
        data: {
          key: { remoteJid: jid, fromMe },
          pushName,
          message: { conversation: text },
        },
      }),
    }).then((r) => r.json());

  // 15a. Ignores bot's own fromMe echo (keeps session alive) and ignores stranger who was never contacted by bot first
  const botLastMsg = sentWa.find((m) => m.number === '628123456789')?.text || '';
  assert.equal(
    (await sendWaWebhook('628123456789@s.whatsapp.net', botLastMsg, { fromMe: true })).ignored,
    true
  );

  const strangerMsg = await sendWaWebhook('6281999888777@s.whatsapp.net', 'halo bro', {
    pushName: 'Teman Pribadi',
  });
  assert.equal(strangerMsg.ignored, true);
  assert.equal(strangerMsg.reason, 'bot_not_initiated');

  // Unregistered stranger sending an RF-... order code is silently ignored (not in DB)
  const strangerTrackOk = await sendWaWebhook('6281999888777@s.whatsapp.net', orderBody.id_pesanan, {
    pushName: 'Orang Asing',
  });
  assert.equal(strangerTrackOk.ignored, true);
  assert.equal(strangerTrackOk.reason, 'phone_not_registered');

  const strangerTrackMissing = await sendWaWebhook('6281999888777@s.whatsapp.net', 'RF-20261225-DEMO01', {
    pushName: 'Orang Asing',
  });
  assert.equal(strangerTrackMissing.ignored, true);
  assert.equal(strangerTrackMissing.reason, 'phone_not_registered');

  // Unregistered user inside an active bot session gets polite refusal instead of order data
  const unregActiveTrack = await sendWaWebhook('628999888777@s.whatsapp.net', orderBody.id_pesanan, {
    pushName: 'Calon Mitra',
  });
  assert.match(unregActiveTrack.data.reply, /hanya dapat digunakan oleh nomor WhatsApp yang sudah terdaftar/);

  // Evolution API v2.3.x @lid with remoteJidAlt + ephemeralMessage + Webhook By Events path:
  // phone present only in pelanggan (not in pesanan) is still ignored; once in pesanan.no_kontak it replies
  db.state.pelanggan.push({
    id_pelanggan: 99,
    nama: 'Yuki',
    email: 'yuki@example.com',
    no_whatsapp: '08888777666',
    password_hash: 'x',
    terakhir_aktif_pada: new Date().toISOString(),
  });
  const pelangganOnlyTrack = await sendWaWebhook('628888777666@s.whatsapp.net', orderBody.id_pesanan, {
    pushName: 'Yuki',
  });
  assert.equal(pelangganOnlyTrack.ignored, true);
  assert.equal(pelangganOnlyTrack.reason, 'phone_not_registered');

  db.state.pesanan.push({
    id_pesanan: 'RF-YUKI-001',
    id_pelanggan: 99,
    tanggal: new Date().toISOString(),
    nama_penerima: 'Yuki',
    no_kontak: '08888777666',
    catatan: null,
    metode_terima: 'AMBIL_SENDIRI',
    jarak_km: 0,
    biaya_ongkir: 0,
    total: 35000,
    status_pesanan: 'SELESAI',
    is_preorder: false,
    estimasi_siap: null,
  });
  const lidEphemeralRes = await fetch(`${base}/api/chatbot/whatsapp/webhook/messages-upsert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event: 'messages.upsert',
      data: {
        key: {
          remoteJid: '149283746512345@lid',
          remoteJidAlt: '628888777666:12@s.whatsapp.net',
          fromMe: false,
        },
        pushName: 'Yuki',
        message: {
          ephemeralMessage: {
            message: {
              extendedTextMessage: { text: 'RF-YUKI-001' },
            },
          },
        },
      },
    }),
  }).then((r) => r.json());
  assert.match(lidEphemeralRes.data.reply, /Selesai/);
  assert.equal(sentWa[sentWa.length - 1].number, '628888777666');

  // IDOR guard: registered user (Yuki) CANNOT read Budi's order via WA bot
  const idorWaTrack = await sendWaWebhook('628888777666@s.whatsapp.net', orderBody.id_pesanan, {
    pushName: 'Yuki',
  });
  assert.match(idorWaTrack.data.reply, /tidak ditemukan/);
  assert.doesNotMatch(idorWaTrack.data.reply, /Sedang Diproses/);

  // Registered user who only sent RF-... still does NOT get a general chat session
  const regChatAfterTrack = await sendWaWebhook('628888777666@s.whatsapp.net', 'halo lagi', {
    pushName: 'Yuki',
  });
  assert.equal(regChatAfterTrack.ignored, true);
  assert.equal(regChatAfterTrack.reason, 'bot_not_initiated');

  // 15b. Bot-initiated customer (Budi, contacted via OTP & order notif) can track valid & invalid orders, menu, FAQ
  const trackWa = await sendWaWebhook('628123456789@s.whatsapp.net', `lacak ${orderBody.id_pesanan}`);
  assert.match(trackWa.data.reply, /Sedang Diproses/);

  const trackMissing = await sendWaWebhook('628123456789@s.whatsapp.net', 'RF-TIDAKADA');
  assert.match(trackMissing.data.reply, /Maaf, kode pesanan \*#RF-TIDAKADA\* tidak ditemukan/);

  const menu1Wa = await sendWaWebhook('628123456789@s.whatsapp.net', '1');
  assert.match(menu1Wa.data.reply, /Ikan Nila Merah Fresh/);

  const faqListWa = await sendWaWebhook('628123456789@s.whatsapp.net', 'faq');
  assert.match(faqListWa.data.reply, /Minimal order kemitraan/);

  const faqHitWa = await sendWaWebhook('628123456789@s.whatsapp.net', 'berapa moq kemitraan?');
  assert.match(faqHitWa.data.reply, /25 kg/);

  const unknownWa = await sendWaWebhook('628123456789@s.whatsapp.net', 'bisa kirim ke surabaya 5 ton?');
  assert.equal(unknownWa.data.terjawab, false);
  assert.ok(
    sentWa.some((m) => m.number === '6281500009999' && m.text.includes('bisa kirim ke surabaya 5 ton?'))
  );

  // 15c. Saying "selesai" closes the bot session so subsequent personal messages are ignored
  const closeWa = await sendWaWebhook('628123456789@s.whatsapp.net', 'selesai');
  assert.match(closeWa.data.reply, /Sesi asisten otomatis telah ditutup/);
  const afterClose = await sendWaWebhook('628123456789@s.whatsapp.net', 'halo lagi');
  assert.equal(afterClose.ignored, true);
  assert.equal(afterClose.reason, 'bot_not_initiated');

  // 15d. Per-sender WA rate limiter allows 10 msgs/min (1 already sent above + 9 here), warns once on 11th, silently drops 12th
  for (let i = 0; i < 9; i += 1) {
    const res = await sendWaWebhook('628999888777@s.whatsapp.net', 'menu', {
      pushName: 'Calon Mitra',
    });
    assert.ok(res.data?.reply);
  }
  const waCountBeforeWarn = sentWa.length;
  const msg11 = await sendWaWebhook('628999888777@s.whatsapp.net', 'spam 11', {
    pushName: 'Calon Mitra',
  });
  assert.equal(msg11.ignored, true);
  assert.equal(msg11.reason, 'rate_limited');
  assert.equal(sentWa.length, waCountBeforeWarn + 1);
  assert.match(sentWa[sentWa.length - 1].text, /Terlalu banyak pesan/);

  const msg12 = await sendWaWebhook('628999888777@s.whatsapp.net', 'spam 12', {
    pushName: 'Calon Mitra',
  });
  assert.equal(msg12.ignored, true);
  assert.equal(msg12.reason, 'rate_limited');
  assert.equal(sentWa.length, waCountBeforeWarn + 1);

  // 15e. Auto-stop after 3 consecutive non-menu/non-faq messages + human takeover on manual admin reply
  const escAutoStop = await fetch(`${base}/api/chatbot/escalate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama: 'Yuki',
      kontak: '+6285511122233',
      ringkasan: 'Minta dihubungi admin',
      alasan: 'MINTA_DIHUBUNGI',
    }),
  });
  assert.equal(escAutoStop.status, 201);

  const miss1 = await sendWaWebhook('6285511122233@s.whatsapp.net', 'nah', { pushName: 'Yuki' });
  assert.equal(miss1.data.terjawab, false);
  const miss2 = await sendWaWebhook('6285511122233@s.whatsapp.net', 'sippp', { pushName: 'Yuki' });
  assert.equal(miss2.data.terjawab, false);
  const countBeforeMiss3 = sentWa.length;
  const miss3 = await sendWaWebhook('6285511122233@s.whatsapp.net', 'mantap deh', { pushName: 'Yuki' });
  assert.equal(miss3.ignored, true);
  assert.equal(miss3.reason, 'auto_stopped_unmatched');
  assert.equal(sentWa.length, countBeforeMiss3);

  // Subsequent casual message stays silent after auto-stop
  const afterAutoStop = await sendWaWebhook('6285511122233@s.whatsapp.net', 'halo bro', {
    pushName: 'Yuki',
  });
  assert.equal(afterAutoStop.ignored, true);
  assert.equal(afterAutoStop.reason, 'bot_not_initiated');

  // Human takeover: manual admin reply (fromMe=true with non-bot text) immediately stops bot
  const escTakeover = await fetch(`${base}/api/chatbot/escalate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama: 'Andi',
      kontak: '+6285544455566',
      ringkasan: 'Tanya grosir',
      alasan: 'MINTA_DIHUBUNGI',
    }),
  });
  assert.equal(escTakeover.status, 201);
  assert.equal(
    (await sendWaWebhook('6285544455566@s.whatsapp.net', 'okee nice', { fromMe: true })).ignored,
    true
  );
  const afterAdminTakeover = await sendWaWebhook('6285544455566@s.whatsapp.net', 'sippp', {
    pushName: 'Andi',
  });
  assert.equal(afterAdminTakeover.ignored, true);
  assert.equal(afterAdminTakeover.reason, 'bot_not_initiated');

  // 16. Expiry sweep cancels expired unpaid order and restores stock without DISTINCT + FOR UPDATE
  const { otp: otpExpired } = await requestCheckoutOtp(base, sentWa, {
    nama: 'Expired Test',
    phone: '+628122223333',
  });
  assert.ok(otpExpired);
  const c3 = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama_penerima: 'Expired Test',
      no_kontak: '+628122223333',
      otp: otpExpired,
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 2 }],
    }),
  });
  const o3 = (await c3.json()).data;
  assert.equal(db.state.produk[0].stok_kg, '26.50');
  const pay3 = db.state.pembayaran.find((p) => p.id_pesanan === o3.id_pesanan);
  pay3.kedaluwarsa_pada = new Date(Date.now() - 60_000).toISOString();

  const swept = await releaseExpiredOrders(db);
  assert.equal(swept, 1);
  assert.equal(db.state.produk[0].stok_kg, '28.50');
  assert.equal(
    db.state.pesanan.find((o) => o.id_pesanan === o3.id_pesanan).status_pesanan,
    'DIBATALKAN'
  );
});

test('IP rate limiter isolates distinct clients behind trustProxy and limits web chatbot', async (t) => {
  const db = createFakeDb();
  const app = createApp(db, { ...TEST_CONFIG, trustProxy: 1 });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  // 1. /api/chatbot/message allows 20 req/min per IP, blocks 21st with 429 + Retry-After
  for (let i = 0; i < 20; i += 1) {
    const r = await fetch(`${base}/api/chatbot/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
      body: JSON.stringify({ isi: `pertanyaan ${i}` }),
    });
    assert.equal(r.status, 200);
  }
  const blocked = await fetch(`${base}/api/chatbot/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
    body: JSON.stringify({ isi: 'spam ke 21' }),
  });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);

  // 2. Different client IP behind the same reverse proxy is not affected
  const otherClient = await fetch(`${base}/api/chatbot/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.20' },
    body: JSON.stringify({ isi: 'halo dari ip lain' }),
  });
  assert.equal(otherClient.status, 200);
});

test('Abandoned OTP blocks phone after 2 unverified sends and does not open WA bot session', async (t) => {
  const db = createFakeDb();
  const sentWa = [];
  const app = createApp(db, {
    ...TEST_CONFIG,
    trustProxy: 1,
    otpCooldownMs: 0,
    waSender: async (msg) => sentWa.push(msg),
  });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const phone = '+628777666555';
  const sendOtp = (ip, email) =>
    fetch(`${base}/api/customer/register/otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({
        nama: 'Batal Daftar',
        email,
        no_whatsapp: phone,
        password: 'password123',
      }),
    });

  // 1st and 2nd unverified OTP succeed (even across different IPs/emails)
  assert.equal((await sendOtp('198.51.100.1', 'batal1@example.com')).status, 200);
  assert.equal((await sendOtp('198.51.100.2', 'batal2@example.com')).status, 200);

  // 3rd attempt to the same phone without verifying is blocked for 24h (429)
  const third = await sendOtp('198.51.100.3', 'batal3@example.com');
  assert.equal(third.status, 429);
  assert.equal(sentWa.length, 2);

  // Abandoned OTP did NOT open a WhatsApp chatbot session
  const waReply = await fetch(`${base}/api/chatbot/whatsapp/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event: 'messages.upsert',
      data: {
        key: { remoteJid: '628777666555@s.whatsapp.net', fromMe: false },
        pushName: 'Batal Daftar',
        message: { conversation: 'halo' },
      },
    }),
  }).then((r) => r.json());
  assert.equal(waReply.ignored, true);
  assert.equal(waReply.reason, 'bot_not_initiated');
});

test('Forgot password via WA OTP resets password, revokes old tokens, and purges 90-day inactive customers safely', async (t) => {
  const db = createFakeDb();
  const sentWa = [];
  const app = createApp(db, {
    ...TEST_CONFIG,
    otpCooldownMs: 0,
    waSender: async (msg) => sentWa.push(msg),
  });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  // Seed 2 customers (active + stale)
  const hashOld = await bcrypt.hash('oldpass123', 4);
  const nowIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 95 * 24 * 60 * 60 * 1000).toISOString();
  db.state.pelanggan.push(
    {
      id_pelanggan: 10,
      nama: 'Rina',
      email: 'rina@example.com',
      no_whatsapp: '+6281312345678',
      password_hash: hashOld,
      terakhir_aktif_pada: nowIso,
      dibuat_pada: nowIso,
      diperbarui_pada: nowIso,
    },
    {
      id_pelanggan: 11,
      nama: 'Lama Tidak Aktif',
      email: 'lama@example.com',
      no_whatsapp: '+6281399990000',
      password_hash: hashOld,
      terakhir_aktif_pada: staleIso,
      dibuat_pada: staleIso,
      diperbarui_pada: staleIso,
    }
  );
  db.state.pesanan.push({
    id_pesanan: 'RF-OLD-001',
    id_pelanggan: 11,
    tanggal: staleIso,
    nama_penerima: 'Lama Tidak Aktif',
    no_kontak: '+6281399990000',
    catatan: null,
    metode_terima: 'AMBIL_SENDIRI',
    jarak_km: 0,
    biaya_ongkir: 0,
    total: 35000,
    status_pesanan: 'SELESAI',
    is_preorder: false,
    estimasi_siap: null,
  });

  // Login Rina to get an existing session token
  const login1 = await fetch(`${base}/api/customer/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'rina@example.com', password: 'oldpass123' }),
  });
  assert.equal(login1.status, 200);
  const oldToken = (await login1.json()).data.token;

  // Unregistered email -> 404
  const notFound = await fetch(`${base}/api/customer/forgot-password/otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'nobody@example.com' }),
  });
  assert.equal(notFound.status, 404);

  // Request forgot-password OTP -> sends to Rina's registered WA + returns masked WA
  const otpRes = await fetch(`${base}/api/customer/forgot-password/otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'rina@example.com' }),
  });
  assert.equal(otpRes.status, 200);
  const otpJson = (await otpRes.json()).data;
  assert.equal(otpJson.no_whatsapp_samaran, '+62813****678');

  const resetMsg = sentWa.find(
    (m) => m.number === '6281312345678' && m.text.includes('Kode OTP Reset Password')
  );
  assert.ok(resetMsg);
  const resetOtp = resetMsg.text.match(/\*(\d{6})\*/)[1];

  // Wrong OTP rejected
  const badReset = await fetch(`${base}/api/customer/forgot-password/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'rina@example.com',
      otp: resetOtp === '000000' ? '111111' : '000000',
      password: 'newpass123',
    }),
  });
  assert.equal(badReset.status, 422);

  // Valid OTP updates password & revokes old token
  const okReset = await fetch(`${base}/api/customer/forgot-password/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'rina@example.com',
      otp: resetOtp,
      password: 'newpass123',
    }),
  });
  assert.equal(okReset.status, 200);

  const meWithOldToken = await fetch(`${base}/api/customer/me`, {
    headers: { Authorization: `Bearer ${oldToken}` },
  });
  assert.equal(meWithOldToken.status, 401);

  const loginOld = await fetch(`${base}/api/customer/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'rina@example.com', password: 'oldpass123' }),
  });
  assert.equal(loginOld.status, 401);

  const loginNew = await fetch(`${base}/api/customer/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'rina@example.com', password: 'newpass123' }),
  });
  assert.equal(loginNew.status, 200);

  // Purge 90-day inactive customer removes id 11 but keeps RF-OLD-001 intact (id_pelanggan = null)
  const purged = await purgeInactiveCustomers(db, 90);
  assert.equal(purged, 1);
  assert.equal(db.state.pelanggan.length, 1);
  assert.equal(db.state.pelanggan[0].id_pelanggan, 10);
  assert.equal(db.state.pesanan.find((o) => o.id_pesanan === 'RF-OLD-001').id_pelanggan, null);
});

test('Admin product image upload validates magic bytes, stores locally, and serves safely', async (t) => {
  const db = createFakeDb();
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf-upload-'));
  const app = createApp(db, { ...TEST_CONFIG, uploadDir });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.close();
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ceo', password: 'secret123' }),
  });
  const adminToken = (await loginRes.json()).data.token;

  // Reject unauthenticated upload
  const noAuth = await fetch(`${base}/api/admin/products/upload`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
  });
  assert.equal(noAuth.status, 401);

  // Reject spoofed non-image payload
  const spoofed = await fetch(`${base}/api/admin/products/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      Authorization: `Bearer ${adminToken}`,
    },
    body: Buffer.from('<script>alert(1)</script>'),
  });
  assert.equal(spoofed.status, 422);

  // Valid PNG upload succeeds and is served via /api/uploads/produk/:filename
  const validPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64'
  );
  const upRes = await fetch(`${base}/api/admin/products/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      Authorization: `Bearer ${adminToken}`,
    },
    body: validPng,
  });
  assert.equal(upRes.status, 201);
  const upData = (await upRes.json()).data;
  assert.match(upData.foto_url, /^\/api\/uploads\/produk\/produk-[a-f0-9-]+\.png$/);

  const imgRes = await fetch(`${base}${upData.foto_url}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), validPng);

  // Reject traversal filename
  const badPath = await fetch(`${base}/api/uploads/produk/..%2Fpackage.json`);
  assert.equal(badPath.status, 404);

  // Admin product update upserts paket_harga in place without changing existing id_paket
  const updPkg = await fetch(`${base}/api/admin/products/1`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      paket_harga: [
        { jenis: 'GROSIR', berat_kg: 20, harga_paket: 650000 },
        { jenis: 'GROSIR', berat_kg: 50, harga_paket: 1550000 },
      ],
    }),
  });
  assert.equal(updPkg.status, 200);
  const updPkgData = (await updPkg.json()).data;
  const pkg20 = updPkgData.paket_harga.find((p) => p.berat_kg === 20);
  assert.equal(pkg20.id_paket, 1);
  assert.equal(pkg20.harga_paket, 650000);
  assert.equal(updPkgData.paket_harga.length, 2);
});

test('Static QRIS guest checkout, proof upload to admin WA, expiry protection, and admin verification', async (t) => {
  const db = createFakeDb();
  const sentWa = [];
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf-proof-'));
  const app = createApp(db, {
    ...TEST_CONFIG,
    midtransServerKey: '',
    midtransApiUrl: '',
    staticQrisUrl: '/qris-statis.png',
    waAdminPhone: '6281500009999',
    uploadDir,
    waSender: async (msg) => sentWa.push(msg),
  });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.close();
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  // 1. Guest checkout without login (requires WA OTP verification first; contains marinasi Pre-Order)
  const { otp: guestOtp } = await requestCheckoutOtp(base, sentWa, {
    nama: 'Guest Pembeli',
    phone: '+6282199998888',
  });
  assert.ok(guestOtp);
  const coRes = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama_penerima: 'Guest Pembeli',
      no_kontak: '+6282199998888',
      otp: guestOtp,
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-marinasi-original', jumlah_kg: 2 }],
    }),
  });
  assert.equal(coRes.status, 201);
  const order = (await coRes.json()).data;

  // 2. Static QRIS endpoint returns mode STATIC (no 503) and does NOT spam WA on popup open
  const waCountBeforeQris = sentWa.length;
  const qrisRes = await fetch(`${base}/api/payments/${order.id_pesanan}/qris`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(qrisRes.status, 200);
  const qrisData = (await qrisRes.json()).data;
  assert.equal(qrisData.mode, 'STATIC');
  assert.equal(qrisData.qris_url, '/qris-statis.png');
  assert.equal(qrisData.bukti_terunggah, false);
  assert.equal(sentWa.length, waCountBeforeQris);

  const validPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64'
  );

  // 3. Proof upload rejects wrong WhatsApp number (403) and spoofed file (422)
  const wrongPhone = await fetch(`${base}/api/payments/${order.id_pesanan}/proof`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Order-Contact': '089999999999' },
    body: validPng,
  });
  assert.equal(wrongPhone.status, 403);

  const spoofProof = await fetch(`${base}/api/payments/${order.id_pesanan}/proof`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Order-Contact': '082199998888' },
    body: Buffer.from('not-an-image'),
  });
  assert.equal(spoofProof.status, 422);

  // 4. Valid guest proof upload saves privately, sends image+caption to WA_ADMIN_PHONE, & protects from expiry sweep
  const upProof = await fetch(`${base}/api/payments/${order.id_pesanan}/proof`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Order-Contact': '082199998888' },
    body: validPng,
  });
  assert.equal(upProof.status, 200);
  const upProofData = (await upProof.json()).data;
  assert.equal(upProofData.bukti_terunggah, true);
  assert.equal(upProofData.admin_wa_notified, true);
  assert.equal(upProofData.customer_wa_notified, true);
  assert.ok(
    sentWa.some(
      (m) =>
        m.number === '6281500009999' &&
        m.text.includes(order.id_pesanan) &&
        m.mediaBase64 === validPng.toString('base64')
    )
  );
  assert.ok(
    sentWa.some(
      (m) =>
        m.number === '6282199998888' &&
        m.text.includes(order.id_pesanan) &&
        m.text.includes('Menunggu Verifikasi Admin')
    )
  );

  // Expiry sweep must NOT cancel an order that already uploaded proof
  const payRow = db.state.pembayaran.find((p) => p.id_pesanan === order.id_pesanan);
  payRow.kedaluwarsa_pada = new Date(Date.now() - 60_000).toISOString();
  assert.equal(await releaseExpiredOrders(db), 0);

  // Public order lookup exposes bukti_terunggah boolean but NOT private bukti_ref URL
  const pubOrder = await (await fetch(`${base}/api/orders/${order.id_pesanan}`)).json();
  assert.equal(pubOrder.data.bukti_terunggah, true);
  assert.equal(pubOrder.data.bukti_ref, undefined);

  // 5. Private proof file requires admin auth
  const noAuthProof = await fetch(`${base}${payRow.bukti_ref}`);
  assert.equal(noAuthProof.status, 401);

  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ceo', password: 'secret123' }),
  });
  const adminToken = (await loginRes.json()).data.token;

  const authProof = await fetch(`${base}${payRow.bukti_ref}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(authProof.status, 200);
  assert.deepEqual(Buffer.from(await authProof.arrayBuffer()), validPng);

  // 6. Admin rejects proof -> notifies guest WA -> guest can re-upload -> admin confirms TERBAYAR
  const rejectRes = await fetch(`${base}/api/admin/orders/${order.id_pesanan}/payment`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ status_bayar: 'GAGAL', catatan: 'Nominal kurang Rp 5.000' }),
  });
  assert.equal(rejectRes.status, 200);
  assert.ok(
    sentWa.some(
      (m) => m.number === '6282199998888' && m.text.includes('Nominal kurang Rp 5.000')
    )
  );

  const reUpload = await fetch(`${base}/api/payments/${order.id_pesanan}/proof`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Order-Contact': '082199998888' },
    body: validPng,
  });
  assert.equal(reUpload.status, 200);

  const confirmRes = await fetch(`${base}/api/admin/orders/${order.id_pesanan}/payment`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ status_bayar: 'TERBAYAR' }),
  });
  assert.equal(confirmRes.status, 200);
  const confirmData = (await confirmRes.json()).data;
  assert.equal(confirmData.status_bayar, 'TERBAYAR');
  assert.ok(confirmData.waktu_bayar);
  assert.ok(confirmData.estimasi_siap);
  assert.ok(
    sentWa.some(
      (m) => m.number === '6282199998888' && m.text.includes('Pembayaran Diterima')
    )
  );
});

test('3-strike IP auto-block, admin manual block/unblock, and guest anti-spam caps', async (t) => {
  const db = createFakeDb();
  const sentWa = [];
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf-ipguard-'));
  const app = createApp(db, {
    ...TEST_CONFIG,
    trustProxy: 1,
    midtransServerKey: '',
    midtransApiUrl: '',
    staticQrisUrl: '',
    waAdminPhone: '6281500009999',
    uploadDir,
    waSender: async (msg) => sentWa.push(msg),
  });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.close();
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ceo', password: 'secret123' }),
  });
  const adminToken = (await loginRes.json()).data.token;

  // 1. Checkout validates Indonesian WA number & caps active unpaid orders at 2 per phone
  const badPhoneCo = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.10' },
    body: JSON.stringify({
      nama_penerima: 'Tamu',
      no_kontak: '12345',
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1 }],
    }),
  });
  assert.equal(badPhoneCo.status, 422);

  const makeGuestOrder = async (ip, phone) => {
    const { res: otpRes, otp } = await requestCheckoutOtp(base, sentWa, {
      nama: 'Tamu',
      phone,
      ip,
    });
    if (otpRes.status !== 200) return otpRes;
    return fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({
        nama_penerima: 'Tamu',
        no_kontak: phone,
        otp,
        metode_terima: 'AMBIL_SENDIRI',
        metode: 'QRIS',
        items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1 }],
      }),
    });
  };

  const co1 = await makeGuestOrder('198.51.100.10', '+6282155551111');
  assert.equal(co1.status, 201);
  const order1 = (await co1.json()).data;

  // Opening static QRIS multiple times when STATIC_QRIS_URL is empty sends 0 extra WA messages
  const waBeforeQris = sentWa.length;
  for (let i = 0; i < 3; i += 1) {
    const q = await fetch(`${base}/api/payments/${order1.id_pesanan}/qris`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.10' },
      body: JSON.stringify({}),
    });
    assert.equal(q.status, 200);
  }
  assert.equal(sentWa.length, waBeforeQris);

  const co2 = await makeGuestOrder('198.51.100.11', '+6282155551111');
  assert.equal(co2.status, 201);
  // 3rd unpaid order for same phone rejected (429) even from a different IP
  const co3 = await makeGuestOrder('198.51.100.12', '+6282155551111');
  assert.equal(co3.status, 429);

  // 2. Per-phone escalation cap: max 2/24h per phone even across distinct IPs
  const sendEsc = (ip, phone) =>
    fetch(`${base}/api/chatbot/escalate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({
        nama: 'Calon Mitra',
        kontak: phone,
        ringkasan: 'Tanya kemitraan bioflok',
        alasan: 'MINTA_DIHUBUNGI',
      }),
    });
  assert.equal((await sendEsc('198.51.100.21', '082177778888')).status, 201);
  assert.equal((await sendEsc('198.51.100.22', '082177778888')).status, 201);
  assert.equal((await sendEsc('198.51.100.23', '082177778888')).status, 429);

  // 3. 3 anomalies from same IP (198.51.100.77) auto-block that IP for 24h
  const badIp = '198.51.100.77';
  const validPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64'
  );
  // Strike 1: spoofed image (422)
  assert.equal(
    (
      await fetch(`${base}/api/payments/${order1.id_pesanan}/proof`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'X-Order-Contact': '082155551111',
          'X-Forwarded-For': badIp,
        },
        body: Buffer.from('fake-file'),
      })
    ).status,
    422
  );
  // Strike 2: wrong WA contact (403)
  assert.equal(
    (
      await fetch(`${base}/api/payments/${order1.id_pesanan}/proof`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'X-Order-Contact': '089999999999',
          'X-Forwarded-For': badIp,
        },
        body: validPng,
      })
    ).status,
    403
  );
  // Strike 3: another spoofed image -> triggers auto-block in ip_terblokir
  assert.equal(
    (
      await fetch(`${base}/api/payments/${order1.id_pesanan}/proof`, {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          'X-Order-Contact': '082155551111',
          'X-Forwarded-For': badIp,
        },
        body: Buffer.from('fake-file-2'),
      })
    ).status,
    422
  );

  // Now 198.51.100.77 is auto-blocked (403 IP_BLOCKED) across ALL public endpoints (catalog, FAQ, tracking, checkout)
  const blockedCo = await makeGuestOrder(badIp, '+6282166669999');
  assert.equal(blockedCo.status, 403);
  assert.equal((await blockedCo.json()).code, 'IP_BLOCKED');

  const blockedCatalog = await fetch(`${base}/api/products`, {
    headers: { 'X-Forwarded-For': badIp },
  });
  assert.equal(blockedCatalog.status, 403);
  assert.equal((await blockedCatalog.json()).code, 'IP_BLOCKED');

  const blockedFaq = await fetch(`${base}/api/faq`, {
    headers: { 'X-Forwarded-For': badIp },
  });
  assert.equal(blockedFaq.status, 403);

  const blockedTrack = await fetch(`${base}/api/orders/${order1.id_pesanan}`, {
    headers: { 'X-Forwarded-For': badIp },
  });
  assert.equal(blockedTrack.status, 403);

  // Different IP is unaffected
  const cleanCo = await makeGuestOrder('198.51.100.88', '+6282166669999');
  assert.equal(cleanCo.status, 201);

  // Place a 2nd order from 198.51.100.10 to verify full per-IP order history (not only the latest)
  const co1b = await makeGuestOrder('198.51.100.10', '+6282155551199');
  assert.equal(co1b.status, 201);
  const order1b = (await co1b.json()).data;

  // 4. Admin lists blocked IPs + recent anomalies + all IPs that ever placed an order
  const listRes = await fetch(`${base}/api/admin/ip-blocks`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(listRes.status, 200);
  const listData = (await listRes.json()).data;
  const autoRow = listData.blocked.find((b) => b.ip === badIp);
  assert.ok(autoRow);
  assert.equal(autoRow.sumber, 'OTOMATIS');
  assert.equal(autoRow.jumlah_anomali, 3);
  assert.ok(autoRow.berakhir_pada);
  assert.ok(listData.anomalies.some((a) => a.ip === '198.51.100.12'));

  const orderIp10 = listData.order_ips.find((o) => o.ip === '198.51.100.10');
  assert.ok(orderIp10);
  assert.equal(orderIp10.total_pesanan, 2);
  assert.equal(orderIp10.terblokir, false);
  assert.equal(orderIp10.riwayat_pesanan.length, 2);
  assert.ok(orderIp10.riwayat_pesanan.some((r) => r.id_pesanan === order1.id_pesanan));
  assert.ok(orderIp10.riwayat_pesanan.some((r) => r.id_pesanan === order1b.id_pesanan));
  assert.ok(orderIp10.produk_dipesan.includes('Ikan Nila Merah Fresh'));
  assert.ok(listData.order_ips.some((o) => o.ip === '198.51.100.88'));

  // Public order lookup must NOT expose ip_pemesan
  const pubOrderLookup = await (await fetch(`${base}/api/orders/${order1.id_pesanan}`)).json();
  assert.equal(pubOrderLookup.data.ip_pemesan, undefined);

  // 5. Admin manually blocks 203.0.113.55 (and rejects invalid IP)
  const invalidBlock = await fetch(`${base}/api/admin/ip-blocks`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({ ip: 'bukan-ip', alasan: 'Tes' }),
  });
  assert.equal(invalidBlock.status, 422);

  const manualIp = '203.0.113.55';
  const manualBlock = await fetch(`${base}/api/admin/ip-blocks`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify({
      ip: manualIp,
      alasan: 'Spam manual dari admin',
      durasi_menit: 60,
    }),
  });
  assert.equal(manualBlock.status, 201);
  assert.equal((await makeGuestOrder(manualIp, '+6282144443333')).status, 403);

  // Admin routes are NEVER blocked even if coming from a blocked IP
  const adminFromBlockedIp = await fetch(`${base}/api/admin/ip-blocks`, {
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'X-Forwarded-For': manualIp,
    },
  });
  assert.equal(adminFromBlockedIp.status, 200);

  // 6. Admin unblocks badIp -> requests from badIp succeed again
  const unblockRes = await fetch(`${base}/api/admin/ip-blocks/${encodeURIComponent(badIp)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(unblockRes.status, 200);
  const afterUnblock = await makeGuestOrder(badIp, '+6282133332222');
  assert.equal(afterUnblock.status, 201);
});

test('Guest checkout requires WhatsApp OTP; abandoned OTP and cancelled orders enter admin watchlist', async (t) => {
  const db = createFakeDb();
  const sentWa = [];
  const app = createApp(db, {
    ...TEST_CONFIG,
    trustProxy: 1,
    otpCooldownMs: 0,
    checkoutOtpTtlMs: 40,
    waSender: async (msg) => sentWa.push(msg),
  });
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(() => server.close());

  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ceo', password: 'secret123' }),
  });
  const adminToken = (await loginRes.json()).data.token;

  // 1. Guest checkout without OTP is rejected (422)
  const noOtpRes = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.40' },
    body: JSON.stringify({
      nama_penerima: 'Tanpa OTP',
      no_kontak: '+6282188887777',
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1 }],
    }),
  });
  assert.equal(noOtpRes.status, 422);

  // 2. Abandoned OTP (never submitted before TTL) enters admin watchlist as OTP_TIDAK_DIVERIFIKASI
  const abandon1 = await requestCheckoutOtp(base, sentWa, {
    nama: 'Iseng',
    phone: '+6282188887777',
    ip: '198.51.100.41',
  });
  assert.equal(abandon1.res.status, 200);
  assert.ok(abandon1.otp);
  await new Promise((r) => setTimeout(r, 60));

  const watch1 = await (
    await fetch(`${base}/api/admin/ip-blocks`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();
  const otpRow = watch1.data.watchlist.find((w) => w.ip === '198.51.100.41');
  assert.ok(otpRow);
  assert.equal(otpRow.category, 'OTP_TIDAK_DIVERIFIKASI');
  assert.equal(otpRow.last_phone, '+6282188887777');

  // 3. Anti-OTP bombing: 2nd unverified OTP succeeds, 3rd attempt to same phone is blocked (429) even from another IP
  const abandon2 = await requestCheckoutOtp(base, sentWa, {
    nama: 'Iseng',
    phone: '+6282188887777',
    ip: '198.51.100.42',
  });
  assert.equal(abandon2.res.status, 200);
  const abandon3 = await requestCheckoutOtp(base, sentWa, {
    nama: 'Iseng',
    phone: '+6282188887777',
    ip: '198.51.100.43',
  });
  assert.equal(abandon3.res.status, 429);

  // 4. Verified guest cancels order before payment -> enters admin watchlist as PESANAN_TIDAK_DIPROSES
  const appNormal = createApp(db, {
    ...TEST_CONFIG,
    trustProxy: 1,
    otpCooldownMs: 0,
    checkoutOtpTtlMs: 60_000,
    waSender: async (msg) => sentWa.push(msg),
  });
  const srv2 = appNormal.listen(0);
  const base2 = `http://127.0.0.1:${srv2.address().port}`;
  t.after(() => srv2.close());

  const cancelIp = '198.51.100.51';
  const { otp: validOtp } = await requestCheckoutOtp(base2, sentWa, {
    nama: 'Batal Bayar',
    phone: '+6282199991111',
    ip: cancelIp,
  });
  assert.ok(validOtp);
  const okOrderRes = await fetch(`${base2}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': cancelIp },
    body: JSON.stringify({
      nama_penerima: 'Batal Bayar',
      no_kontak: '+6282199991111',
      otp: validOtp,
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1 }],
    }),
  });
  assert.equal(okOrderRes.status, 201);
  const okOrder = (await okOrderRes.json()).data;

  const cancelOrderRes = await fetch(`${base2}/api/orders/${okOrder.id_pesanan}/cancel`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': cancelIp,
      'X-Order-Contact': '+6282199991111',
    },
    body: JSON.stringify({}),
  });
  assert.equal(cancelOrderRes.status, 200);

  const watch2 = await (
    await fetch(`${base2}/api/admin/ip-blocks`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();
  const cancelRow = watch2.data.watchlist.find((w) => w.ip === cancelIp);
  assert.ok(cancelRow);
  assert.equal(cancelRow.category, 'PESANAN_TIDAK_DIPROSES');
  assert.equal(cancelRow.pesanan_terakhir, okOrder.id_pesanan);
});

test('Security fixes 1-6: package min kg, cancel & qris proof guards, WA webhook fail-closed, Midtrans cancelled/amount guards, slug & foto_url validation', async (t) => {
  const db = createFakeDb();
  const sentWa = [];
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rf-sec-'));
  const app = createApp(db, {
    ...TEST_CONFIG,
    trustProxy: 1,
    otpCooldownMs: 0,
    midtransApiUrl: '',
    staticQrisUrl: '/qris-statis.png',
    waAdminPhone: '6281500009999',
    evolutionWebhookSecret: 'rahasia-webhook-123',
    uploadDir,
    waSender: async (msg) => sentWa.push(msg),
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.close();
    await fs.rm(uploadDir, { recursive: true, force: true });
  });

  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ceo', password: 'secret123' }),
  });
  const adminToken = (await loginRes.json()).data.token;

  // 1. Wholesale package cannot be abused with qty < paket.berat_kg (cart & checkout)
  const badCartPkg = await fetch(`${base}/api/cart`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'nila-merah-fresh', id_paket: 1, jumlah_kg: 1 }),
  });
  assert.equal(badCartPkg.status, 422);

  const { otp: otpPkg } = await requestCheckoutOtp(base, sentWa, {
    nama: 'Pembeli',
    phone: '+6282155550001',
    ip: '198.51.100.60',
  });
  const badCoPkg = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.60' },
    body: JSON.stringify({
      nama_penerima: 'Pembeli',
      no_kontak: '+6282155550001',
      otp: otpPkg,
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', id_paket: 1, jumlah_kg: 1 }],
    }),
  });
  assert.equal(badCoPkg.status, 422);

  // Valid order (no package abuse) succeeds using the same still-valid OTP
  const goodCo = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.60' },
    body: JSON.stringify({
      nama_penerima: 'Pembeli',
      no_kontak: '+6282155550001',
      otp: otpPkg,
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 2 }],
    }),
  });
  assert.equal(goodCo.status, 201);
  const order = (await goodCo.json()).data;

  // 2. Cancel rejects unauthenticated / wrong-contact caller (403)
  const badCancel = await fetch(`${base}/api/orders/${order.id_pesanan}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.61' },
    body: JSON.stringify({}),
  });
  assert.equal(badCancel.status, 403);

  // Upload valid proof -> cancel with owner contact (409) AND qris force_new (409) are BOTH blocked
  const validPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
    'base64'
  );
  const upProof = await fetch(`${base}/api/payments/${order.id_pesanan}/proof`, {
    method: 'POST',
    headers: {
      'Content-Type': 'image/png',
      'X-Order-Contact': '082155550001',
      'X-Forwarded-For': '198.51.100.60',
    },
    body: validPng,
  });
  assert.equal(upProof.status, 200);

  const cancelAfterProof = await fetch(`${base}/api/orders/${order.id_pesanan}/cancel`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Order-Contact': '082155550001',
      'X-Forwarded-For': '198.51.100.60',
    },
    body: JSON.stringify({}),
  });
  assert.equal(cancelAfterProof.status, 409);

  // 3. force_new on /qris cannot wipe uploaded proof (409)
  const wipeProofRes = await fetch(`${base}/api/payments/${order.id_pesanan}/qris`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.62' },
    body: JSON.stringify({ force_new: true }),
  });
  assert.equal(wipeProofRes.status, 409);

  // 4. WA webhook checks ?secret= BEFORE apikey header, rejects wrong secret (401), and fails closed (503) when secret unset without waSender
  const waOkDespiteApikey = await fetch(
    `${base}/api/chatbot/whatsapp/webhook?secret=rahasia-webhook-123`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: 'other-evolution-key' },
      body: JSON.stringify({ event: 'connection.update', data: {} }),
    }
  );
  assert.equal(waOkDespiteApikey.status, 200);

  const waBadSecret = await fetch(
    `${base}/api/chatbot/whatsapp/webhook?secret=salah`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'connection.update', data: {} }),
    }
  );
  assert.equal(waBadSecret.status, 401);

  const appNoSecret = createApp(db, { ...TEST_CONFIG, evolutionWebhookSecret: '' });
  const srvNoSecret = appNoSecret.listen(0);
  t.after(() => srvNoSecret.close());
  const waFailClosed = await fetch(
    `http://127.0.0.1:${srvNoSecret.address().port}/api/chatbot/whatsapp/webhook`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'connection.update', data: {} }),
    }
  );
  assert.equal(waFailClosed.status, 503);

  // 5. Midtrans webhook rejects gross_amount mismatch (422) and refuses to mark DIBATALKAN order as TERBAYAR
  const makeSig = (oid, code, gross) =>
    crypto
      .createHash('sha512')
      .update(`${oid}${code}${gross}${TEST_CONFIG.midtransServerKey}`)
      .digest('hex');

  const wrongGross = await fetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      order_id: order.id_pesanan,
      status_code: '200',
      gross_amount: '1000',
      transaction_status: 'settlement',
      signature_key: makeSig(order.id_pesanan, '200', '1000'),
    }),
  });
  assert.equal(wrongGross.status, 422);

  // Create & cancel another order, then send late Midtrans settlement -> does NOT mark TERBAYAR or send paid WA
  const { otp: otpLate } = await requestCheckoutOtp(base, sentWa, {
    nama: 'Late Buyer',
    phone: '+6282155550002',
    ip: '198.51.100.63',
  });
  const lateCo = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.63' },
    body: JSON.stringify({
      nama_penerima: 'Late Buyer',
      no_kontak: '+6282155550002',
      otp: otpLate,
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1 }],
    }),
  });
  const lateOrder = (await lateCo.json()).data;
  assert.equal(
    (
      await fetch(`${base}/api/orders/${lateOrder.id_pesanan}/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Order-Contact': '+6282155550002',
          'X-Forwarded-For': '198.51.100.63',
        },
        body: JSON.stringify({}),
      })
    ).status,
    200
  );

  const waBeforeLate = sentWa.length;
  const grossLate = String(lateOrder.total);
  const lateHook = await fetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      order_id: lateOrder.id_pesanan,
      status_code: '200',
      gross_amount: grossLate,
      transaction_status: 'settlement',
      transaction_id: 'mid-late-1',
      signature_key: makeSig(lateOrder.id_pesanan, '200', grossLate),
    }),
  });
  assert.equal(lateHook.status, 200);
  const lateHookJson = (await lateHook.json()).data;
  assert.equal(lateHookJson.late_payment_on_cancelled, true);
  assert.notEqual(lateHookJson.status_bayar, 'TERBAYAR');
  assert.equal(sentWa.length, waBeforeLate);

  // 6. Product rejects dangerous foto_url (422) and returns 422 (not 500) on duplicate slug
  const badFoto = await fetch(`${base}/api/admin/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      nama: 'Ikan Tes XSS',
      kategori: 'fresh',
      varian: 'SEGAR',
      harga_per_kg: 30000,
      stok_kg: 10,
      foto_url: 'javascript:alert(1)',
      status: 'AKTIF',
      lama_po_hari: 0,
    }),
  });
  assert.equal(badFoto.status, 422);

  const dupSlug = await fetch(`${base}/api/admin/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      nama: 'Ikan Nila Merah Fresh',
      slug: 'nila-merah-fresh',
      kategori: 'fresh',
      varian: 'SEGAR',
      harga_per_kg: 35000,
      stok_kg: 10,
      foto_url: 'https://example.com/nila.jpg',
      status: 'AKTIF',
      lama_po_hari: 0,
    }),
  });
  assert.equal(dupSlug.status, 422);
});

test('Security fixes 7-11: public order PII masking, admin login lockout, security headers, and admin cancel payment sync', async (t) => {
  const db = createFakeDb();
  const sentWa = [];
  const app = createApp(db, {
    ...TEST_CONFIG,
    trustProxy: 1,
    otpCooldownMs: 0,
    waSender: async (msg) => sentWa.push(msg),
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  // 1. Security headers present on responses
  const upRes = await fetch(`${base}/up`);
  assert.equal(upRes.status, 200);
  assert.equal(upRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(upRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(upRes.headers.get('referrer-policy'), 'no-referrer');

  // 2. Admin login lockout after 5 failed attempts for same IP+username (429 on 6th)
  for (let i = 0; i < 5; i += 1) {
    const fail = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.90' },
      body: JSON.stringify({ username: 'ceo', password: 'wrong-password' }),
    });
    assert.equal(fail.status, 401);
  }
  const locked = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.90' },
    body: JSON.stringify({ username: 'ceo', password: 'secret123' }),
  });
  assert.equal(locked.status, 429);

  // Admin from another IP logs in normally
  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.91' },
    body: JSON.stringify({ username: 'ceo', password: 'secret123' }),
  });
  assert.equal(loginRes.status, 200);
  const adminToken = (await loginRes.json()).data.token;

  // 3. Public GET /api/orders/:id masks phone & hides lat/lng for non-owner, shows full for owner contact
  const { otp } = await requestCheckoutOtp(base, sentWa, {
    nama: 'Budi Privasi',
    phone: '+6282199994444',
    ip: '198.51.100.92',
  });
  const coRes = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.92' },
    body: JSON.stringify({
      nama_penerima: 'Budi Privasi',
      no_kontak: '+6282199994444',
      otp,
      metode_terima: 'DIANTAR',
      alamat_lengkap: 'Jl. Melawai 10',
      kota_kabupaten: 'Jakarta Selatan',
      kode_pos: '12160',
      latitude: -6.2442,
      longitude: 106.8006,
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1 }],
    }),
  });
  assert.equal(coRes.status, 201);
  const order = (await coRes.json()).data;

  const anonLookup = await (
    await fetch(`${base}/api/orders/${order.id_pesanan}`, {
      headers: { 'X-Forwarded-For': '198.51.100.93' },
    })
  ).json();
  assert.equal(anonLookup.data.no_kontak, '+62821****444');
  assert.equal(anonLookup.data.alamat.latitude, undefined);
  assert.equal(anonLookup.data.alamat.longitude, undefined);
  assert.equal(anonLookup.data.alamat.kota_kabupaten, 'Jakarta Selatan');

  const ownerLookup = await (
    await fetch(`${base}/api/orders/${order.id_pesanan}`, {
      headers: {
        'X-Forwarded-For': '198.51.100.92',
        'X-Order-Contact': '082199994444',
      },
    })
  ).json();
  assert.equal(ownerLookup.data.no_kontak, '+6282199994444');
  assert.equal(ownerLookup.data.alamat.latitude, -6.2442);

  // 4. Admin confirming payment then cancelling paid order syncs pembayaran.status_bayar to DIKEMBALIKAN
  const confirmPay = await fetch(`${base}/api/admin/orders/${order.id_pesanan}/payment`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status_bayar: 'TERBAYAR' }),
  });
  assert.equal(confirmPay.status, 200);

  const adminCancelPaid = await fetch(`${base}/api/admin/orders/${order.id_pesanan}/status`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status_baru: 'DIBATALKAN', catatan: 'Stok rusak, refund ke pembeli' }),
  });
  assert.equal(adminCancelPaid.status, 200);
  const cancelledData = (await adminCancelPaid.json()).data;
  assert.equal(cancelledData.status_pesanan, 'DIBATALKAN');
  assert.equal(cancelledData.status_bayar, 'DIKEMBALIKAN');

  // 5. Expired Midtrans order (bukti_ref = transactionId, NOT uploaded proof) MUST expire & restore stock
  const stockBeforeMid = Number(db.state.produk[0].stok_kg);
  const { otp: otpMid } = await requestCheckoutOtp(base, sentWa, {
    nama: 'Midtrans Expire',
    phone: '+6282199995555',
    ip: '198.51.100.94',
  });
  const midCo = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.94' },
    body: JSON.stringify({
      nama_penerima: 'Midtrans Expire',
      no_kontak: '+6282199995555',
      otp: otpMid,
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 3 }],
    }),
  });
  const midOrder = (await midCo.json()).data;
  const midPay = db.state.pembayaran.find((p) => p.id_pesanan === midOrder.id_pesanan);
  midPay.bukti_ref = 'midtrans-tx-uuid-123';
  midPay.kedaluwarsa_pada = new Date(Date.now() - 60_000).toISOString();
  assert.equal(await releaseExpiredOrders(db), 1);
  assert.equal(Number(db.state.produk[0].stok_kg), stockBeforeMid);

  // 6. Rate limiter protects /api/ongkir/hitung (30/min) and /api/cart (40/min)
  for (let i = 0; i < 30; i += 1) {
    const r = await fetch(`${base}/api/ongkir/hitung`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.95' },
      body: JSON.stringify({ metode_terima: 'AMBIL_SENDIRI', berat_kg: 2 }),
    });
    assert.equal(r.status, 200);
  }
  const ongkir429 = await fetch(`${base}/api/ongkir/hitung`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.95' },
    body: JSON.stringify({ metode_terima: 'AMBIL_SENDIRI', berat_kg: 2 }),
  });
  assert.equal(ongkir429.status, 429);

  for (let i = 0; i < 40; i += 1) {
    const r = await fetch(`${base}/api/cart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.96' },
      body: JSON.stringify({ slug: 'nila-merah-fresh', jumlah_kg: 1 }),
    });
    assert.equal(r.status, 200);
  }
  const cart429 = await fetch(`${base}/api/cart`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.96' },
    body: JSON.stringify({ slug: 'nila-merah-fresh', jumlah_kg: 1 }),
  });
  assert.equal(cart429.status, 429);

  // 7. SQL filter before LIMIT on /api/admin/orders finds matching order even with limit=1
  const searchOrders = await (
    await fetch(`${base}/api/admin/orders?q=Budi%20Privasi&limit=1`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();
  assert.equal(searchOrders.data.length, 1);
  assert.equal(searchOrders.data[0].id_pesanan, order.id_pesanan);

  // 8. Customer login lockout after 5 failed attempts for same IP+email (429 on 6th)
  for (let i = 0; i < 5; i += 1) {
    const failCust = await fetch(`${base}/api/customer/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.97' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong' }),
    });
    assert.equal(failCust.status, 401);
  }
  const lockedCust = await fetch(`${base}/api/customer/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.97' },
    body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong' }),
  });
  assert.equal(lockedCust.status, 429);

  // 9. Blocked IP cannot access Swagger /api/docs.json (403 IP_BLOCKED)
  await fetch(`${base}/api/admin/ip-blocks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ ip: '198.51.100.98', alasan: 'Tes blokir docs', durasi_menit: 60 }),
  });
  const blockedDocs = await fetch(`${base}/api/docs.json`, {
    headers: { 'X-Forwarded-For': '198.51.100.98' },
  });
  assert.equal(blockedDocs.status, 403);
  assert.equal((await blockedDocs.json()).code, 'IP_BLOCKED');
});

test('Forensic fixes 1-3: int/bigint overflow guards, concurrent OTP race lock, shipping pre-tx, and upper bounds', async (t) => {
  const baseDb = createFakeDb();
  let txCount = 0;
  let txDelayMs = 0;
  const db = {
    state: baseDb.state,
    query: baseDb.query,
    withTransaction: async (fn) => {
      txCount += 1;
      if (txDelayMs > 0) {
        await new Promise((r) => setTimeout(r, txDelayMs));
      }
      return baseDb.withTransaction(fn);
    },
  };
  const sentWa = [];
  const app = createApp(db, {
    ...TEST_CONFIG,
    trustProxy: 1,
    otpCooldownMs: 0,
    waSender: async (msg) => sentWa.push(msg),
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  const loginRes = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ceo', password: 'secret123' }),
  });
  assert.equal(loginRes.status, 200);
  const adminToken = (await loginRes.json()).data.token;

  // 1. >64-bit Bearer token ID does not trigger 500 on authAdmin or optionalCustomer routes
  const bigBearer = 'Bearer 999999999999999999999999999|secret';
  const authOverflow = await fetch(`${base}/api/user`, {
    headers: { Authorization: bigBearer },
  });
  assert.equal(authOverflow.status, 401);

  const optCustOverflow = await fetch(`${base}/api/products`, {
    headers: { Authorization: bigBearer },
  });
  assert.equal(optCustOverflow.status, 200);

  // >32-bit int4 ID params return 404 (not 500)
  for (const [method, url, headers] of [
    ['GET', '/api/products/99999999999999', {}],
    ['PUT', '/api/admin/products/99999999999999', { Authorization: `Bearer ${adminToken}` }],
    ['DELETE', '/api/admin/products/99999999999999', { Authorization: `Bearer ${adminToken}` }],
    ['DELETE', '/api/cart/99999999999999', {}],
    ['PUT', '/api/admin/faq/99999999999999', { Authorization: `Bearer ${adminToken}` }],
    ['PUT', '/api/admin/alerts/99999999999999/follow-up', { Authorization: `Bearer ${adminToken}` }],
  ]) {
    const r = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      ...(method === 'PUT' ? { body: JSON.stringify({}) } : {}),
    });
    assert.equal(r.status, 404, `Expected 404 for ${method} ${url}, got ${r.status}`);
  }

  // 2. Concurrent guest checkout with 1 OTP: only 1 succeeds (201), parallel call gets 409
  const { otp: raceOtp } = await requestCheckoutOtp(base, sentWa, {
    nama: 'Race Buyer',
    phone: '+6282177770001',
    ip: '198.51.100.110',
  });
  assert.ok(raceOtp);

  // Out-of-Jabodetabek is rejected BEFORE db.withTransaction and releases inFlight lock
  txCount = 0;
  const outOfZone = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.110' },
    body: JSON.stringify({
      nama_penerima: 'Race Buyer',
      no_kontak: '+6282177770001',
      otp: raceOtp,
      metode_terima: 'DIANTAR',
      alamat_lengkap: 'Jl. Braga 1',
      kota_kabupaten: 'Bandung',
      kode_pos: '40111',
      latitude: -6.9175,
      longitude: 107.6191,
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1 }],
    }),
  });
  assert.equal(outOfZone.status, 422);
  assert.equal(txCount, 0);

  // Now fire 2 parallel checkouts with the same still-valid OTP while transaction takes 40ms
  txDelayMs = 40;
  const racePayload = JSON.stringify({
    nama_penerima: 'Race Buyer',
    no_kontak: '+6282177770001',
    otp: raceOtp,
    metode_terima: 'AMBIL_SENDIRI',
    metode: 'QRIS',
    items: [{ slug: 'nila-merah-fresh', jumlah_kg: 1 }],
  });
  const [r1, r2] = await Promise.all([
    fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.110' },
      body: racePayload,
    }),
    fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.110' },
      body: racePayload,
    }),
  ]);
  txDelayMs = 0;
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 409]);
  assert.equal(db.state.pesanan.length, 1);

  // 3. Upper bounds reject oversized items array, huge quantities, and huge product numbers (422)
  const tooManyItems = Array.from({ length: 51 }, () => ({
    slug: 'nila-merah-fresh',
    jumlah_kg: 1,
  }));
  const resTooMany = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.111' },
    body: JSON.stringify({
      nama_penerima: 'Spam Item',
      no_kontak: '+6282177770002',
      otp: '123456',
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: tooManyItems,
    }),
  });
  assert.equal(resTooMany.status, 422);

  const resHugeQtyCo = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.111' },
    body: JSON.stringify({
      nama_penerima: 'Huge Qty',
      no_kontak: '+6282177770002',
      otp: '123456',
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 100000 }],
    }),
  });
  assert.equal(resHugeQtyCo.status, 422);

  const resHugeQtyCart = await fetch(`${base}/api/cart`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.111' },
    body: JSON.stringify({ slug: 'nila-merah-fresh', jumlah_kg: 100000 }),
  });
  assert.equal(resHugeQtyCart.status, 422);

  const resHugePrice = await fetch(`${base}/api/admin/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      nama: 'Ikan Sultan',
      kategori: 'fresh',
      varian: 'SEGAR',
      harga_per_kg: 999999999999,
      stok_kg: 10,
      status: 'AKTIF',
      lama_po_hari: 0,
    }),
  });
  assert.equal(resHugePrice.status, 422);

  // 4. Product archive & restore flow
  // 4a. Cannot archive SEGAR product while active MARINASI depends on it (422)
  const archParentBlocked = await fetch(`${base}/api/admin/products/1`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status: 'DIARSIPKAN' }),
  });
  assert.equal(archParentBlocked.status, 422);

  // 4b. Product with order history (id 1) is archived on DELETE once its MARINASI child is archived
  const archChild = await fetch(`${base}/api/admin/products/2`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status: 'DIARSIPKAN' }),
  });
  assert.equal(archChild.status, 200);
  assert.equal((await archChild.json()).data.status, 'DIARSIPKAN');

  const delParentWithHistory = await fetch(`${base}/api/admin/products/1`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(delParentWithHistory.status, 200);
  const delParentJson = await delParentWithHistory.json();
  assert.equal(delParentJson.deleted, false);
  assert.equal(delParentJson.archived, true);
  assert.equal(delParentJson.data.status, 'DIARSIPKAN');

  // Public catalog hides archived products
  const pubAfterArch = await (await fetch(`${base}/api/products`)).json();
  assert.equal(pubAfterArch.data.length, 0);

  // Cannot restore MARINASI while source SEGAR is still archived (422)
  const restoreChildBlocked = await fetch(`${base}/api/admin/products/2`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status: 'AKTIF' }),
  });
  assert.equal(restoreChildBlocked.status, 422);

  // Restore SEGAR then MARINASI -> both visible again
  assert.equal(
    (
      await fetch(`${base}/api/admin/products/1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ status: 'AKTIF' }),
      })
    ).status,
    200
  );
  assert.equal(
    (
      await fetch(`${base}/api/admin/products/2`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ status: 'AKTIF' }),
      })
    ).status,
    200
  );
  const pubAfterRestore = await (await fetch(`${base}/api/products`)).json();
  assert.equal(pubAfterRestore.data.length, 2);

  // 4c. Standalone product with NO order history is permanently deleted
  const createTemp = await fetch(`${base}/api/admin/products`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({
      nama: 'Ikan Sementara',
      kategori: 'lainnya',
      varian: 'SEGAR',
      harga_per_kg: 25000,
      stok_kg: 5,
      status: 'AKTIF',
      lama_po_hari: 0,
    }),
  });
  assert.equal(createTemp.status, 201);
  const tempId = (await createTemp.json()).data.id_produk;
  const delTemp = await fetch(`${base}/api/admin/products/${tempId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(delTemp.status, 200);
  assert.equal((await delTemp.json()).deleted, true);
  assert.equal(db.state.produk.some((p) => p.id_produk === tempId), false);

  // 5. Security review fixes 1-5:
  // 5a. Web chatbot IDOR: stranger cannot hijack or overwrite another user's id_percakapan
  const victimMsg = await (
    await fetch(`${base}/api/chatbot/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.120' },
      body: JSON.stringify({ session_id: 'victim-session-1', isi: 'halo tanya harga' }),
    })
  ).json();
  const victimConvId = victimMsg.data.id_percakapan;

  const attackerEsc = await fetch(`${base}/api/chatbot/escalate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.121' },
    body: JSON.stringify({
      id_percakapan: victimConvId,
      session_id: 'attacker-session-9',
      nama: 'Penyerang',
      kontak: '081299990001',
      ringkasan: 'Menimpa percakapan korban',
    }),
  });
  assert.equal(attackerEsc.status, 201);
  const attackerEscData = (await attackerEsc.json()).data;
  assert.notEqual(attackerEscData.id_percakapan, victimConvId);
  const victimConv = db.state.percakapan.find((c) => c.id_percakapan === victimConvId);
  assert.notEqual(victimConv.nama_calon_mitra, 'Penyerang');

  // 5b. Midtrans webhook with 128-char multi-byte UTF-8 signature_key returns 401 (never crashes 500)
  const utf8SigHook = await fetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      order_id: 'RF-TEST-UTF8',
      status_code: '200',
      gross_amount: '35000',
      transaction_status: 'settlement',
      signature_key: 'é'.repeat(128),
    }),
  });
  assert.equal(utf8SigHook.status, 401);

  // 5c. Password > 72 characters rejected cleanly with 422 on admin login & customer register/login
  const hugePass = 'a'.repeat(73);
  assert.equal(
    (
      await fetch(`${base}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.122' },
        body: JSON.stringify({ username: 'ceo', password: hugePass }),
      })
    ).status,
    422
  );
  assert.equal(
    (
      await fetch(`${base}/api/customer/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.122' },
        body: JSON.stringify({ email: 'test@example.com', password: hugePass }),
      })
    ).status,
    422
  );
  assert.equal(
    (
      await fetch(`${base}/api/customer/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.122' },
        body: JSON.stringify({
          nama: 'Panjang',
          email: 'panjang@example.com',
          no_whatsapp: '081234567890',
          password: hugePass,
          otp: '123456',
        }),
      })
    ).status,
    422
  );

  // 5d. Duplicate email check on /customer/register happens before consuming OTP & catches 23505 -> 422
  const dupPayload = {
    nama: 'Dup User',
    email: 'dup@example.com',
    no_whatsapp: '+6281277776666',
    password: 'password123',
  };
  assert.equal(
    (
      await fetch(`${base}/api/customer/register/otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.123' },
        body: JSON.stringify(dupPayload),
      })
    ).status,
    200
  );
  const dupOtp = sentWa
    .slice()
    .reverse()
    .find((m) => m.number === '6281277776666')
    .text.match(/\*(\d{6})\*/)[1];
  // Simulate email already registered in the meantime
  db.state.pelanggan.push({
    id_pelanggan: 999,
    nama: 'Existing',
    email: 'dup@example.com',
    no_whatsapp: '+6281200000000',
    password_hash: 'x',
    terakhir_aktif_pada: new Date().toISOString(),
  });
  const dupReg = await fetch(`${base}/api/customer/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.123' },
    body: JSON.stringify({ ...dupPayload, otp: dupOtp }),
  });
  assert.equal(dupReg.status, 422);

  // 6. Security review fixes 6-8:
  // 6a. POST /api/chatbot/message rejects isi > 1000 chars (422)
  const hugeChat = await fetch(`${base}/api/chatbot/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.124' },
    body: JSON.stringify({ isi: 'x'.repeat(1001) }),
  });
  assert.equal(hugeChat.status, 422);

  // 6b. PUT /api/admin/orders/:id/payment rejects duplicate GAGAL (409) without duplicate WA
  const existingOrderId = db.state.pesanan[0].id_pesanan;
  const firstReject = await fetch(`${base}/api/admin/orders/${existingOrderId}/payment`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status_bayar: 'GAGAL', catatan: 'Tolak pertama' }),
  });
  assert.equal(firstReject.status, 200);
  const waAfterFirstReject = sentWa.length;
  const secondReject = await fetch(`${base}/api/admin/orders/${existingOrderId}/payment`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ status_bayar: 'GAGAL', catatan: 'Tolak ganda' }),
  });
  assert.equal(secondReject.status, 409);
  assert.equal(sentWa.length, waAfterFirstReject);

  // 6c. GET /api/payments/:id/status rate limited at 40/min per IP (429 on 41st)
  for (let i = 0; i < 40; i += 1) {
    const r = await fetch(`${base}/api/payments/${existingOrderId}/status`, {
      headers: { 'X-Forwarded-For': '198.51.100.125' },
    });
    assert.equal(r.status, 200);
  }
  const status429 = await fetch(`${base}/api/payments/${existingOrderId}/status`, {
    headers: { 'X-Forwarded-For': '198.51.100.125' },
  });
  assert.equal(status429.status, 429);

  // 7. Final audit fixes 1-4:
  // 7a. Rejected (GAGAL) payment keeps grace window until kedaluwarsa_pada, then auto-cancels & restores stock
  const rejectedPay = db.state.pembayaran.find((p) => p.id_pesanan === existingOrderId);
  assert.equal(rejectedPay.status_bayar, 'GAGAL');
  assert.equal(await releaseExpiredOrders(db), 0); // Still inside grace period
  const stockBeforeGagalExpire = Number(db.state.produk[0].stok_kg);
  rejectedPay.kedaluwarsa_pada = new Date(Date.now() - 60_000).toISOString();
  assert.equal(await releaseExpiredOrders(db), 1);
  assert.equal(Number(db.state.produk[0].stok_kg), stockBeforeGagalExpire + 1);
  assert.equal(
    db.state.pesanan.find((o) => o.id_pesanan === existingOrderId).status_pesanan,
    'DIBATALKAN'
  );

  // 7b. OTP 429 distinguishes 5m cooldown (otp_active: true) vs 24h abandon ban (otp_active: false)
  const appCd = createApp(db, {
    ...TEST_CONFIG,
    trustProxy: 1,
    otpCooldownMs: 300_000,
    waSender: async (msg) => sentWa.push(msg),
  });
  const srvCd = appCd.listen(0);
  const baseCd = `http://127.0.0.1:${srvCd.address().port}`;
  t.after(() => srvCd.close());

  assert.equal(
    (
      await fetch(`${baseCd}/api/checkout/otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.130' },
        body: JSON.stringify({ nama_penerima: 'Cooldown', no_kontak: '+6282188881111' }),
      })
    ).status,
    200
  );
  const cdRes = await fetch(`${baseCd}/api/checkout/otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.130' },
    body: JSON.stringify({ nama_penerima: 'Cooldown', no_kontak: '+6282188881111' }),
  });
  assert.equal(cdRes.status, 429);
  assert.equal((await cdRes.json()).data.otp_active, true);

  // 24h abandon ban (on app with otpCooldownMs: 0) returns otp_active: false
  for (let i = 0; i < 2; i += 1) {
    assert.equal(
      (
        await fetch(`${base}/api/checkout/otp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.131' },
          body: JSON.stringify({ nama_penerima: 'Ban24', no_kontak: '+6282188882222' }),
        })
      ).status,
      200
    );
  }
  const ban24Res = await fetch(`${base}/api/checkout/otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.131' },
    body: JSON.stringify({ nama_penerima: 'Ban24', no_kontak: '+6282188882222' }),
  });
  assert.equal(ban24Res.status, 429);
  assert.equal((await ban24Res.json()).data.otp_active, false);

  // 7c. GET /api/admin/orders?status_bayar=GAGAL&limit=1 filters in SQL before LIMIT
  const paidOrderId = 'RF-NEWEST-PAID';
  db.state.pesanan.push({
    id_pesanan: paidOrderId,
    id_pelanggan: null,
    tanggal: new Date(Date.now() + 60_000).toISOString(),
    nama_penerima: 'Terbaru Lunas',
    no_kontak: '+6282188883333',
    catatan: null,
    metode_terima: 'AMBIL_SENDIRI',
    jarak_km: 0,
    biaya_ongkir: 0,
    total: 35000,
    status_pesanan: 'BARU',
    is_preorder: false,
    estimasi_siap: null,
  });
  db.state.pembayaran.push({
    id_pembayaran: 9999,
    id_pesanan: paidOrderId,
    metode: 'QRIS',
    jumlah: 35000,
    status_bayar: 'TERBAYAR',
    qris_url: null,
    kedaluwarsa_pada: null,
    waktu_bayar: new Date().toISOString(),
    bukti_ref: null,
  });
  const filterGagal = await (
    await fetch(`${base}/api/admin/orders?status_bayar=GAGAL&limit=1`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  ).json();
  assert.equal(filterGagal.data.length, 1);
  assert.equal(filterGagal.data[0].id_pesanan, existingOrderId);
});
