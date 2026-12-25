-- Menambah kolom aktivitas terakhir pelanggan untuk pembersihan akun tidak aktif (90 hari)

ALTER TABLE pelanggan
    ADD COLUMN IF NOT EXISTS terakhir_aktif_pada TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_pelanggan_terakhir_aktif
    ON pelanggan (terakhir_aktif_pada);
