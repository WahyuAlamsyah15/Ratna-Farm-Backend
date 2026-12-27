// Seeder data dummy untuk development & testing Ratna Farm (idempoten, aman dijalankan berulang)
// Jangan pakai kredensial dummy ini di lingkungan produksi tanpa mengganti password admin.
import bcrypt from 'bcryptjs';
import db from '../src/db.js';

async function seed() {
  const adminPass = await bcrypt.hash('admin123', 10);
  const marketingPass = await bcrypt.hash('marketing123', 10);
  const customerPass = await bcrypt.hash('password123', 10);

  await db.withTransaction(async (client) => {
    // 1. Admin
    await client.query(
      `INSERT INTO admin (nama, username, password_hash, peran)
       VALUES
         ('CEO Ratna Farm', 'admin', $1, 'CEO'),
         ('Staf Marketing Ratna Farm', 'marketing', $2, 'Staf Marketing')
       ON CONFLICT (username) DO NOTHING`,
      [adminPass, marketingPass]
    );
    const adminRow = (
      await client.query("SELECT id_admin FROM admin WHERE username = 'admin' LIMIT 1")
    ).rows[0];
    const adminId = adminRow?.id_admin ?? null;

    // 2. Pelanggan contoh
    await client.query(
      `INSERT INTO pelanggan (nama, email, no_whatsapp, password_hash)
       VALUES
         ('Budi Santoso', 'budi@example.com', '+6281234567890', $1),
         ('Siti Rahmawati', 'siti@example.com', '+6281398765432', $1)
       ON CONFLICT (email) DO NOTHING`,
      [customerPass]
    );
    const budiId = (
      await client.query("SELECT id_pelanggan FROM pelanggan WHERE email = 'budi@example.com' LIMIT 1")
    ).rows[0]?.id_pelanggan ?? null;
    const sitiId = (
      await client.query("SELECT id_pelanggan FROM pelanggan WHERE email = 'siti@example.com' LIMIT 1")
    ).rows[0]?.id_pelanggan ?? null;

    // 3. Produk SEGAR terlebih dahulu
    const segarProducts = [
      {
        slug: 'nila-merah-fresh',
        nama: 'Ikan Nila Merah Fresh',
        kategori: 'fresh',
        harga_per_kg: 35000,
        stok_kg: 120,
        deskripsi: 'Ikan nila merah bioflok segar dipanen harian, daging tebal dan bebas bau tanah.',
        status: 'AKTIF',
        label: 'Paling Laris',
      },
      {
        slug: 'gurame-fresh',
        nama: 'Ikan Gurame Fresh',
        kategori: 'fresh',
        harga_per_kg: 52000,
        stok_kg: 30,
        deskripsi: 'Ikan gurame segar pilihan siap olah untuk kebutuhan rumah tangga maupun resto.',
        status: 'AKTIF',
        label: null,
      },
      {
        slug: 'lele-fresh',
        nama: 'Ikan Lele Bioflok Fresh',
        kategori: 'fresh',
        harga_per_kg: 26000,
        stok_kg: 40,
        deskripsi: 'Ikan lele budidaya sistem bioflok bersih tanpa lumpur.',
        status: 'AKTIF',
        label: null,
      },
    ];

    for (const p of segarProducts) {
      await client.query(
        `INSERT INTO produk
           (slug, nama, kategori, varian, harga_per_kg, foto_url, deskripsi,
            status, label, stok_kg, lama_po_hari, id_produk_sumber)
         VALUES ($1, $2, $3, 'SEGAR', $4, '', $5, $6, $7, $8, 0, NULL)
         ON CONFLICT (slug) DO NOTHING`,
        [p.slug, p.nama, p.kategori, p.harga_per_kg, p.deskripsi, p.status, p.label, p.stok_kg]
      );
    }

    const nilaId = (
      await client.query("SELECT id_produk FROM produk WHERE slug = 'nila-merah-fresh' LIMIT 1")
    ).rows[0]?.id_produk;

    // 4. Produk MARINASI (mengikuti stok nila-merah-fresh)
    const marinasiProducts = [
      {
        slug: 'nila-marinasi-original',
        nama: 'Ikan Nila Marinasi - Varian Original',
        deskripsi: 'Ikan nila bersih sisik & insang dengan bumbu kuning rempah alami siap goreng/bakar.',
        label: 'Favorit',
      },
      {
        slug: 'nila-marinasi-pedas-gurih',
        nama: 'Ikan Nila Marinasi - Pedas Gurih',
        deskripsi: 'Ikan nila marinasi bumbu balado pedas gurih siap masak, pre-order 1 hari.',
        label: 'Baru',
      },
    ];

    for (const p of marinasiProducts) {
      await client.query(
        `INSERT INTO produk
           (slug, nama, kategori, varian, harga_per_kg, foto_url, deskripsi,
            status, label, stok_kg, lama_po_hari, id_produk_sumber)
         VALUES ($1, $2, 'marinasi', 'MARINASI', 45000, '', $3, 'AKTIF', $4, NULL, 1, $5)
         ON CONFLICT (slug) DO NOTHING`,
        [p.slug, p.nama, p.deskripsi, p.label, nilaId]
      );
    }

    const marOrigId = (
      await client.query("SELECT id_produk FROM produk WHERE slug = 'nila-marinasi-original' LIMIT 1")
    ).rows[0]?.id_produk;
    const marPedasId = (
      await client.query("SELECT id_produk FROM produk WHERE slug = 'nila-marinasi-pedas-gurih' LIMIT 1")
    ).rows[0]?.id_produk;

    // 5. Paket Harga (ECERAN & GROSIR)
    const paketList = [
      [nilaId, 'ECERAN', 5, 170000],
      [nilaId, 'GROSIR', 20, 660000],
      [nilaId, 'GROSIR', 50, 1600000],
      [nilaId, 'GROSIR', 100, 3100000],
      [marOrigId, 'GROSIR', 20, 860000],
      [marPedasId, 'GROSIR', 20, 860000],
    ];
    for (const [pid, jenis, berat, harga] of paketList) {
      if (!pid) continue;
      await client.query(
        `INSERT INTO paket_harga (id_produk, jenis, berat_kg, harga_paket)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id_produk, berat_kg) DO NOTHING`,
        [pid, jenis, berat, harga]
      );
    }

    const pkgNila20 = (
      await client.query(
        'SELECT id_paket FROM paket_harga WHERE id_produk = $1 AND berat_kg = 20 LIMIT 1',
        [nilaId]
      )
    ).rows[0]?.id_paket ?? null;

    // 6. Pesanan dummy (6 skenario untuk /lacak-pesanan, bot WA, dan laporan admin)
    const now = Date.now();
    const hoursAgo = (h) => new Date(now - h * 3600 * 1000).toISOString();
    const hoursAhead = (h) => new Date(now + h * 3600 * 1000).toISOString();

    const dummyOrders = [
      {
        id: 'RF-20261225-DEMO01',
        id_pelanggan: budiId,
        tanggal: hoursAgo(48),
        nama_penerima: 'Budi Santoso',
        no_kontak: '+6281234567890',
        catatan: 'Bersihkan sisik dan isi perut',
        metode_terima: 'DIANTAR',
        jarak_km: 12,
        biaya_ongkir: 36000,
        status_pesanan: 'SELESAI',
        status_bayar: 'TERBAYAR',
        is_preorder: false,
        estimasi_siap: null,
        alamat: {
          alamat_lengkap: 'Jl. Melawai Raya No. 12, Kebayoran Baru',
          kota_kabupaten: 'Jakarta Selatan',
          kode_pos: '12160',
          latitude: -6.2442,
          longitude: 106.8006,
        },
        items: [{ id_produk: nilaId, id_paket: pkgNila20, jumlah_kg: 20, harga_satuan: 33000, subtotal: 660000 }],
        riwayat: [
          [null, 'BARU', null, hoursAgo(48), 'Pesanan berhasil dibuat.'],
          ['BARU', 'DIPROSES', adminId, hoursAgo(47), 'Ikan sedang dipanen & dibersihkan.'],
          ['DIPROSES', 'DIKIRIM_SIAP_DIAMBIL', adminId, hoursAgo(45), 'Kurir berpendingin menuju lokasi.'],
          ['DIKIRIM_SIAP_DIAMBIL', 'SELESAI', adminId, hoursAgo(43), 'Pesanan diterima pelanggan.'],
        ],
      },
      {
        id: 'RF-TEST-BARU',
        id_pelanggan: budiId,
        tanggal: hoursAgo(0.1),
        nama_penerima: 'Budi Santoso',
        no_kontak: '+6281234567890',
        catatan: 'Menunggu pembayaran QRIS',
        metode_terima: 'AMBIL_SENDIRI',
        jarak_km: null,
        biaya_ongkir: 0,
        status_pesanan: 'BARU',
        status_bayar: 'BELUM_DIBAYAR',
        kedaluwarsa_pada: hoursAhead(0.5),
        is_preorder: false,
        estimasi_siap: null,
        alamat: null,
        items: [{ id_produk: nilaId, id_paket: null, jumlah_kg: 3, harga_satuan: 35000, subtotal: 105000 }],
        riwayat: [[null, 'BARU', null, hoursAgo(0.1), 'Pesanan berhasil dibuat.']],
      },
      {
        id: 'RF-TEST-GAGAL',
        id_pelanggan: sitiId,
        tanggal: hoursAgo(3),
        nama_penerima: 'Siti Rahmawati',
        no_kontak: '+6281398765432',
        catatan: 'Simulasi QRIS kedaluwarsa untuk tes Bayar Ulang',
        metode_terima: 'AMBIL_SENDIRI',
        jarak_km: null,
        biaya_ongkir: 0,
        status_pesanan: 'BARU',
        status_bayar: 'GAGAL',
        kedaluwarsa_pada: hoursAgo(2),
        is_preorder: false,
        estimasi_siap: null,
        alamat: null,
        items: [{ id_produk: nilaId, id_paket: null, jumlah_kg: 2, harga_satuan: 35000, subtotal: 70000 }],
        riwayat: [[null, 'BARU', null, hoursAgo(3), 'Pesanan berhasil dibuat.']],
      },
      {
        id: 'RF-TEST-PROSES',
        id_pelanggan: sitiId,
        tanggal: hoursAgo(6),
        nama_penerima: 'Siti Rahmawati',
        no_kontak: '+6281398765432',
        catatan: 'Pesanan Pre-Order marinasi',
        metode_terima: 'DIANTAR',
        jarak_km: 8.5,
        biaya_ongkir: 17000,
        status_pesanan: 'DIPROSES',
        status_bayar: 'TERBAYAR',
        is_preorder: true,
        estimasi_siap: hoursAhead(18),
        alamat: {
          alamat_lengkap: 'Jl. Jatiasih Raya No. 45',
          kota_kabupaten: 'Kota Bekasi',
          kode_pos: '17423',
          latitude: -6.2921,
          longitude: 106.9612,
        },
        items: [{ id_produk: marOrigId, id_paket: null, jumlah_kg: 4, harga_satuan: 45000, subtotal: 180000 }],
        riwayat: [
          [null, 'BARU', null, hoursAgo(6), 'Pesanan berhasil dibuat.'],
          ['BARU', 'DIPROSES', adminId, hoursAgo(5), 'Sedang dimarinasi bumbu rempah.'],
        ],
      },
      {
        id: 'RF-TEST-KIRIM',
        id_pelanggan: budiId,
        tanggal: hoursAgo(12),
        nama_penerima: 'Resto Dapur Nusantara',
        no_kontak: '+6281234567890',
        catatan: 'Titip ke bagian dapur belakang',
        metode_terima: 'DIANTAR',
        jarak_km: 15,
        biaya_ongkir: 45000,
        status_pesanan: 'DIKIRIM_SIAP_DIAMBIL',
        status_bayar: 'TERBAYAR',
        is_preorder: false,
        estimasi_siap: null,
        alamat: {
          alamat_lengkap: 'Jl. Margonda Raya No. 88',
          kota_kabupaten: 'Kota Depok',
          kode_pos: '16424',
          latitude: -6.3726,
          longitude: 106.8325,
        },
        items: [{ id_produk: marPedasId, id_paket: null, jumlah_kg: 6, harga_satuan: 45000, subtotal: 270000 }],
        riwayat: [
          [null, 'BARU', null, hoursAgo(12), 'Pesanan berhasil dibuat.'],
          ['BARU', 'DIPROSES', adminId, hoursAgo(10), 'Pesanan disiapkan.'],
          ['DIPROSES', 'DIKIRIM_SIAP_DIAMBIL', adminId, hoursAgo(1), 'Dalam pengiriman kurir berpendingin.'],
        ],
      },
      {
        id: 'RF-TEST-BATAL',
        id_pelanggan: null,
        tanggal: hoursAgo(24),
        nama_penerima: 'Pembeli Tamu',
        no_kontak: '+6285700001111',
        catatan: 'Contoh pesanan dibatalkan',
        metode_terima: 'AMBIL_SENDIRI',
        jarak_km: null,
        biaya_ongkir: 0,
        status_pesanan: 'DIBATALKAN',
        status_bayar: 'GAGAL',
        kedaluwarsa_pada: hoursAgo(23),
        is_preorder: false,
        estimasi_siap: null,
        alamat: null,
        items: [{ id_produk: nilaId, id_paket: null, jumlah_kg: 2, harga_satuan: 35000, subtotal: 70000 }],
        riwayat: [
          [null, 'BARU', null, hoursAgo(24), 'Pesanan berhasil dibuat.'],
          ['BARU', 'DIBATALKAN', null, hoursAgo(23), 'Pembayaran kedaluwarsa.'],
        ],
      },
    ];

    for (const o of dummyOrders) {
      const subtotal = o.items.reduce((sum, it) => sum + it.subtotal, 0);
      const total = subtotal + o.biaya_ongkir;
      const insOrder = await client.query(
        `INSERT INTO pesanan
           (id_pesanan, id_pelanggan, tanggal, nama_penerima, no_kontak, catatan,
            metode_terima, jarak_km, biaya_ongkir, total, status_pesanan,
            is_preorder, estimasi_siap)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (id_pesanan) DO NOTHING
         RETURNING id_pesanan`,
        [
          o.id,
          o.id_pelanggan,
          o.tanggal,
          o.nama_penerima,
          o.no_kontak,
          o.catatan,
          o.metode_terima,
          o.jarak_km,
          o.biaya_ongkir,
          total,
          o.status_pesanan,
          o.is_preorder,
          o.estimasi_siap,
        ]
      );
      if (!insOrder.rows[0]) continue;

      if (o.alamat) {
        await client.query(
          `INSERT INTO alamat_pengiriman
             (id_pesanan, alamat_lengkap, kota_kabupaten, kode_pos, latitude, longitude)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            o.id,
            o.alamat.alamat_lengkap,
            o.alamat.kota_kabupaten,
            o.alamat.kode_pos,
            o.alamat.latitude,
            o.alamat.longitude,
          ]
        );
      }

      for (const it of o.items) {
        if (!it.id_produk) continue;
        await client.query(
          `INSERT INTO detail_pesanan
             (id_pesanan, id_produk, id_paket, jumlah_kg, harga_satuan, subtotal)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [o.id, it.id_produk, it.id_paket, it.jumlah_kg, it.harga_satuan, it.subtotal]
        );
      }

      await client.query(
        `INSERT INTO pembayaran
           (id_pesanan, metode, jumlah, status_bayar, qris_url,
            kedaluwarsa_pada, waktu_bayar, bukti_ref)
         VALUES ($1, 'QRIS', $2, $3, NULL, $4, $5, $6)`,
        [
          o.id,
          total,
          o.status_bayar,
          o.kedaluwarsa_pada ?? null,
          o.status_bayar === 'TERBAYAR' ? o.tanggal : null,
          o.status_bayar === 'TERBAYAR' ? `SEED-${o.id}` : null,
        ]
      );

      for (const [lama, baru, byAdmin, waktu, cat] of o.riwayat) {
        await client.query(
          `INSERT INTO riwayat_status_pesanan
             (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [o.id, lama, baru, byAdmin, waktu, cat]
        );
      }
    }

    // 7. Basis Pengetahuan FAQ Chatbot
    const faqs = [
      [
        'Berapa minimal pemesanan grosir & kemitraan?',
        'grosir, minimal, moq, kemitraan',
        'Harga grosir mulai dari paket 20 kg ikan nila segar, dan kontrak pasokan rutin B2B mulai 25 kg per pengiriman.',
      ],
      [
        'Apakah ikan nila Ratna Farm bau lumpur?',
        'bau, lumpur, tanah, bioflok',
        'Tidak. Seluruh ikan nila dibudidayakan di kolam terpal bioflok bundar tanpa dasar lumpur dengan aerasi 24 jam dan probiotik alami.',
      ],
      [
        'Wilayah mana saja yang dilayani pengiriman?',
        'pengiriman, jabodetabek, kirim, ongkir, wilayah',
        'Pengiriman kurir melayani seluruh wilayah Jabodetabek. Gratis ongkir untuk jarak sampai 4 km atau pilih Ambil Sendiri di kolam Jatikramat, Bekasi.',
      ],
      [
        'Berapa lama pre-order ikan nila marinasi?',
        'marinasi, preorder, po, berapa lama, siap',
        'Varian marinasi diproses segar sesuai pesanan dengan estimasi siap 1 hari setelah pembayaran QRIS terkonfirmasi lunas.',
      ],
      [
        'Metode pembayaran apa yang tersedia?',
        'bayar, pembayaran, qris, transfer',
        'Pembayaran menggunakan QRIS (bisa dipindai lewat semua m-banking & e-wallet) dengan verifikasi otomatis.',
      ],
    ];
    for (const [pertanyaan, kataKunci, jawaban] of faqs) {
      const exists = await client.query(
        'SELECT 1 FROM basis_pengetahuan WHERE pertanyaan = $1 LIMIT 1',
        [pertanyaan]
      );
      if (exists.rows.length === 0) {
        await client.query(
          `INSERT INTO basis_pengetahuan (pertanyaan, kata_kunci, jawaban, aktif)
           VALUES ($1, $2, $3, TRUE)`,
          [pertanyaan, kataKunci, jawaban]
        );
      }
    }

    // 8. Contoh Percakapan & Alert Calon Mitra
    const dummyAlerts = [
      {
        pengirimId: 'seed-mitra-1',
        kanal: 'WEBSITE',
        nama: 'Bu Ratih (Resto Dapur Ratih)',
        kontak: '+6281322009911',
        alasan: 'MINTA_DIHUBUNGI',
        ringkasan: 'Ingin pasokan rutin nila marinasi 30 kg per minggu untuk resto di Bekasi.',
        status: 'TERKIRIM',
        penindak: null,
        waktu: hoursAgo(2),
      },
      {
        pengirimId: 'seed-mitra-2',
        kanal: 'WHATSAPP',
        nama: 'Andi Firmansyah',
        kontak: '+6285712345566',
        alasan: 'TIDAK_TERJAWAB',
        ringkasan: 'Apakah bisa kerja sama pengiriman rutin frozen ke Bandung?',
        status: 'DITINDAKLANJUTI',
        penindak: adminId,
        waktu: hoursAgo(20),
      },
    ];

    for (const a of dummyAlerts) {
      const exists = await client.query(
        'SELECT id_percakapan FROM percakapan WHERE id_pengirim = $1 LIMIT 1',
        [a.pengirimId]
      );
      if (exists.rows.length > 0) continue;

      const conv = await client.query(
        `INSERT INTO percakapan
           (id_pelanggan, kanal, id_pengirim, nama_calon_mitra, kontak, waktu_mulai, status)
         VALUES (NULL, $1, $2, $3, $4, $5, $6)
         RETURNING id_percakapan`,
        [
          a.kanal,
          a.pengirimId,
          a.nama,
          a.kontak,
          a.waktu,
          a.status === 'DITINDAKLANJUTI' ? 'SELESAI' : 'DITERUSKAN',
        ]
      );
      const convId = conv.rows[0].id_percakapan;

      await client.query(
        `INSERT INTO pesan_chat (id_percakapan, isi, pengirim, terjawab, waktu_kirim)
         VALUES ($1, $2, 'CALON_MITRA', FALSE, $3)`,
        [convId, a.ringkasan, a.waktu]
      );
      await client.query(
        `INSERT INTO alert_admin
           (id_percakapan, alasan, ringkasan, kontak_calon_mitra, waktu_kirim, status, id_admin_penindak)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [convId, a.alasan, a.ringkasan, a.kontak, a.waktu, a.status, a.penindak]
      );
    }
  });

  console.log('Seed data dummy selesai (admin: admin/admin123, pelanggan: budi@example.com/password123).');
  await db.close();
}

seed().catch((err) => {
  console.error('Seed gagal:', err);
  process.exit(1);
});
