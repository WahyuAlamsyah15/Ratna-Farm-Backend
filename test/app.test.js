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
    if (q.startsWith('SELECT id_paket, id_produk FROM paket_harga WHERE id_paket')) {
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
      return {
        rows: state.produk
          .filter((p) => p.id_produk_sumber === Number(params[0]))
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
    if (q.startsWith('UPDATE produk SET stok_kg = $1')) {
      const p = state.produk.find((x) => x.id_produk === Number(params[1]));
      if (p) p.stok_kg = Number(params[0]).toFixed(2);
      return { rows: [] };
    }
    if (q.startsWith('UPDATE produk SET')) {
      const id = Number(params[params.length - 1]);
      const p = state.produk.find((x) => x.id_produk === id);
      return { rows: p ? [{ ...p }] : [] };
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
      return {
        rows: state.pesanan.filter((o) => o.status_pesanan !== 'DIBATALKAN'),
      };
    }
    if (q.startsWith('SELECT * FROM pesanan ORDER BY tanggal DESC')) {
      return { rows: [...state.pesanan] };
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
              p.status_bayar === 'BELUM_DIBAYAR' &&
              p.kedaluwarsa_pada &&
              new Date(p.kedaluwarsa_pada).getTime() <= now
          );
          const hasPaidOrActive = pays.some(
            (p) =>
              p.status_bayar === 'TERBAYAR' ||
              (p.status_bayar === 'BELUM_DIBAYAR' &&
                p.kedaluwarsa_pada &&
                new Date(p.kedaluwarsa_pada).getTime() > now)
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
      const pay = {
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
    if (q.startsWith("UPDATE pembayaran SET status_bayar = 'TERBAYAR'")) {
      const p = state.pembayaran.find((x) => x.id_pembayaran === Number(params[2]));
      if (p) {
        p.status_bayar = 'TERBAYAR';
        p.waktu_bayar = params[0];
        p.bukti_ref = params[1];
      }
      return { rows: [] };
    }
    if (q.startsWith("UPDATE pembayaran SET status_bayar = 'GAGAL'")) {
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
        rows: state.percakapan.filter((c) => c.id_percakapan === Number(params[0])),
      };
    }
    if (q.startsWith('UPDATE percakapan SET nama_calon_mitra')) {
      const c = state.percakapan.find((x) => x.id_percakapan === Number(params[3]));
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
  const c2 = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama_penerima: 'Siti',
      no_kontak: '+62811111111',
      metode_terima: 'AMBIL_SENDIRI',
      metode: 'QRIS',
      items: [{ slug: 'nila-merah-fresh', jumlah_kg: 3.5 }],
    }),
  });
  const o2 = (await c2.json()).data;
  assert.equal(db.state.produk[0].stok_kg, '25.00');

  const cancelRes = await fetch(`${base}/api/orders/${o2.id_pesanan}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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

  // Stranger sending an RF-... order code gets direct tracking reply without opening a general bot session
  const strangerTrackOk = await sendWaWebhook('6281999888777@s.whatsapp.net', orderBody.id_pesanan, {
    pushName: 'Pelanggan Baru',
  });
  assert.match(strangerTrackOk.data.reply, /Sedang Diproses/);

  const strangerTrackMissing = await sendWaWebhook('6281999888777@s.whatsapp.net', 'RF-20261225-DEMO01', {
    pushName: 'Pelanggan Baru',
  });
  assert.match(strangerTrackMissing.data.reply, /Maaf, kode pesanan \*#RF-20261225-DEMO01\* tidak ditemukan/);

  const strangerChatAfterTrack = await sendWaWebhook('6281999888777@s.whatsapp.net', 'halo lagi', {
    pushName: 'Pelanggan Baru',
  });
  assert.equal(strangerChatAfterTrack.ignored, true);
  assert.equal(strangerChatAfterTrack.reason, 'bot_not_initiated');

  // Evolution API v2.3.x @lid with remoteJidAlt + ephemeralMessage + Webhook By Events path
  const lidEphemeralRes = await fetch(`${base}/api/chatbot/whatsapp/webhook/messages-upsert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event: 'messages.upsert',
      data: {
        key: {
          remoteJid: '149283746512345@lid',
          remoteJidAlt: '628888777666@s.whatsapp.net',
          fromMe: false,
        },
        pushName: 'Yuki',
        message: {
          ephemeralMessage: {
            message: {
              extendedTextMessage: { text: orderBody.id_pesanan },
            },
          },
        },
      },
    }),
  }).then((r) => r.json());
  assert.match(lidEphemeralRes.data.reply, /Sedang Diproses/);
  assert.equal(sentWa[sentWa.length - 1].number, '628888777666');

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

  // 15d. Per-sender WA rate limiter allows 10 msgs/min, warns once on 11th, silently drops 12th
  for (let i = 0; i < 10; i += 1) {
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
  const c3 = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nama_penerima: 'Expired Test',
      no_kontak: '+628122223333',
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
