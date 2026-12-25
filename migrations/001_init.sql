-- Migrasi PostgreSQL lengkap sesuai class_diagram_ratna_farm_final.drawio
-- Mencakup 15 tabel domain + personal_access_tokens (Sanctum-compatible)

CREATE TABLE IF NOT EXISTS personal_access_tokens (
    id BIGSERIAL PRIMARY KEY,
    tokenable_type VARCHAR(255) NOT NULL,
    tokenable_id BIGINT NOT NULL,
    name TEXT NOT NULL,
    token VARCHAR(64) NOT NULL UNIQUE,
    abilities TEXT,
    last_used_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pat_tokenable
    ON personal_access_tokens (tokenable_type, tokenable_id);
CREATE INDEX IF NOT EXISTS idx_pat_expires_at
    ON personal_access_tokens (expires_at);

CREATE TABLE IF NOT EXISTS pelanggan (
    id_pelanggan SERIAL PRIMARY KEY,
    nama VARCHAR(100) NOT NULL,
    email VARCHAR(100) NOT NULL UNIQUE,
    no_whatsapp VARCHAR(20) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admin (
    id_admin SERIAL PRIMARY KEY,
    nama VARCHAR(100) NOT NULL,
    username VARCHAR(50) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    peran VARCHAR(30) NOT NULL,
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS produk (
    id_produk SERIAL PRIMARY KEY,
    slug VARCHAR(120) NOT NULL UNIQUE,
    nama VARCHAR(100) NOT NULL,
    kategori VARCHAR(50) NOT NULL,
    varian VARCHAR(20) NOT NULL CHECK (varian IN ('SEGAR', 'MARINASI')),
    harga_per_kg NUMERIC(12, 2) NOT NULL,
    foto_url VARCHAR(255) NOT NULL,
    deskripsi TEXT NOT NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('AKTIF', 'HABIS')),
    label VARCHAR(50),
    stok_kg NUMERIC(10, 2),
    lama_po_hari INTEGER NOT NULL,
    id_produk_sumber INTEGER REFERENCES produk(id_produk),
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS paket_harga (
    id_paket SERIAL PRIMARY KEY,
    id_produk INTEGER NOT NULL REFERENCES produk(id_produk) ON DELETE CASCADE,
    jenis VARCHAR(20) NOT NULL CHECK (jenis IN ('ECERAN', 'GROSIR')),
    berat_kg NUMERIC(8, 2) NOT NULL,
    harga_paket NUMERIC(12, 2) NOT NULL,
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS keranjang (
    id_keranjang SERIAL PRIMARY KEY,
    session_id VARCHAR(100) NOT NULL UNIQUE,
    id_pelanggan INTEGER REFERENCES pelanggan(id_pelanggan),
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS item_keranjang (
    id_item SERIAL PRIMARY KEY,
    id_keranjang INTEGER NOT NULL REFERENCES keranjang(id_keranjang) ON DELETE CASCADE,
    id_produk INTEGER NOT NULL REFERENCES produk(id_produk),
    id_paket INTEGER REFERENCES paket_harga(id_paket),
    jumlah_kg NUMERIC(8, 2) NOT NULL,
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_item_keranjang_unique
    ON item_keranjang (id_keranjang, id_produk, COALESCE(id_paket, 0));

CREATE TABLE IF NOT EXISTS pesanan (
    id_pesanan VARCHAR(20) PRIMARY KEY,
    id_pelanggan INTEGER REFERENCES pelanggan(id_pelanggan),
    tanggal TIMESTAMPTZ NOT NULL,
    nama_penerima VARCHAR(100) NOT NULL,
    no_kontak VARCHAR(20) NOT NULL,
    catatan VARCHAR(255),
    metode_terima VARCHAR(20) NOT NULL CHECK (metode_terima IN ('DIANTAR', 'AMBIL_SENDIRI')),
    jarak_km NUMERIC(8, 2),
    biaya_ongkir NUMERIC(12, 2) NOT NULL DEFAULT 0,
    total NUMERIC(12, 2) NOT NULL,
    status_pesanan VARCHAR(30) NOT NULL CHECK (
        status_pesanan IN ('BARU', 'DIPROSES', 'DIKIRIM_SIAP_DIAMBIL', 'SELESAI', 'DIBATALKAN')
    ),
    is_preorder BOOLEAN NOT NULL,
    estimasi_siap TIMESTAMPTZ,
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS detail_pesanan (
    id_detail SERIAL PRIMARY KEY,
    id_pesanan VARCHAR(20) NOT NULL REFERENCES pesanan(id_pesanan) ON DELETE CASCADE,
    id_produk INTEGER NOT NULL REFERENCES produk(id_produk),
    id_paket INTEGER REFERENCES paket_harga(id_paket),
    jumlah_kg NUMERIC(8, 2) NOT NULL,
    harga_satuan NUMERIC(12, 2) NOT NULL,
    subtotal NUMERIC(12, 2) NOT NULL,
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pembayaran (
    id_pembayaran SERIAL PRIMARY KEY,
    id_pesanan VARCHAR(20) NOT NULL REFERENCES pesanan(id_pesanan),
    metode VARCHAR(30) NOT NULL CHECK (metode IN ('QRIS')),
    jumlah NUMERIC(12, 2) NOT NULL,
    status_bayar VARCHAR(30) NOT NULL CHECK (
        status_bayar IN ('BELUM_DIBAYAR', 'TERBAYAR', 'GAGAL', 'DIKEMBALIKAN')
    ),
    qris_url TEXT,
    kedaluwarsa_pada TIMESTAMPTZ,
    waktu_bayar TIMESTAMPTZ,
    bukti_ref VARCHAR(255),
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alamat_pengiriman (
    id_alamat SERIAL PRIMARY KEY,
    id_pesanan VARCHAR(20) NOT NULL UNIQUE REFERENCES pesanan(id_pesanan) ON DELETE CASCADE,
    alamat_lengkap TEXT NOT NULL,
    kota_kabupaten VARCHAR(100) NOT NULL,
    kode_pos VARCHAR(10) NOT NULL,
    latitude DOUBLE PRECISION NOT NULL,
    longitude DOUBLE PRECISION NOT NULL,
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS riwayat_status_pesanan (
    id_riwayat SERIAL PRIMARY KEY,
    id_pesanan VARCHAR(20) NOT NULL REFERENCES pesanan(id_pesanan) ON DELETE CASCADE,
    status_lama VARCHAR(30) CHECK (
        status_lama IN ('BARU', 'DIPROSES', 'DIKIRIM_SIAP_DIAMBIL', 'SELESAI', 'DIBATALKAN')
    ),
    status_baru VARCHAR(30) NOT NULL CHECK (
        status_baru IN ('BARU', 'DIPROSES', 'DIKIRIM_SIAP_DIAMBIL', 'SELESAI', 'DIBATALKAN')
    ),
    id_admin_pengubah INTEGER REFERENCES admin(id_admin),
    waktu_ubah TIMESTAMPTZ NOT NULL,
    catatan VARCHAR(255)
);

CREATE TABLE IF NOT EXISTS basis_pengetahuan (
    id_faq SERIAL PRIMARY KEY,
    pertanyaan VARCHAR(255) NOT NULL,
    kata_kunci VARCHAR(255) NOT NULL,
    jawaban TEXT NOT NULL,
    aktif BOOLEAN NOT NULL,
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS percakapan (
    id_percakapan SERIAL PRIMARY KEY,
    id_pelanggan INTEGER REFERENCES pelanggan(id_pelanggan),
    kanal VARCHAR(20) NOT NULL CHECK (kanal IN ('WEBSITE', 'WHATSAPP')),
    id_pengirim VARCHAR(100) NOT NULL,
    nama_calon_mitra VARCHAR(100) NOT NULL,
    kontak VARCHAR(50) NOT NULL,
    waktu_mulai TIMESTAMPTZ NOT NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('AKTIF', 'DITERUSKAN', 'SELESAI')),
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pesan_chat (
    id_pesan SERIAL PRIMARY KEY,
    id_percakapan INTEGER NOT NULL REFERENCES percakapan(id_percakapan) ON DELETE CASCADE,
    isi TEXT NOT NULL,
    pengirim VARCHAR(20) NOT NULL CHECK (pengirim IN ('CALON_MITRA', 'CHATBOT')),
    terjawab BOOLEAN NOT NULL,
    waktu_kirim TIMESTAMPTZ NOT NULL,
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alert_admin (
    id_alert SERIAL PRIMARY KEY,
    id_percakapan INTEGER NOT NULL REFERENCES percakapan(id_percakapan),
    alasan VARCHAR(30) NOT NULL CHECK (alasan IN ('TIDAK_TERJAWAB', 'MINTA_DIHUBUNGI')),
    ringkasan TEXT NOT NULL,
    kontak_calon_mitra VARCHAR(50) NOT NULL,
    waktu_kirim TIMESTAMPTZ NOT NULL,
    status VARCHAR(30) NOT NULL CHECK (status IN ('TERKIRIM', 'DITINDAKLANJUTI')),
    id_admin_penindak INTEGER REFERENCES admin(id_admin),
    dibuat_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    diperbarui_pada TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
