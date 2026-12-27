-- Memperbaiki FK id_paket agar update/hapus paket_harga tidak bentrok dengan pesanan/keranjang
-- serta menambah index pada kolom foreign key dan filter query utama

ALTER TABLE detail_pesanan
    DROP CONSTRAINT IF EXISTS detail_pesanan_id_paket_fkey;
ALTER TABLE detail_pesanan
    ADD CONSTRAINT detail_pesanan_id_paket_fkey
    FOREIGN KEY (id_paket) REFERENCES paket_harga(id_paket) ON DELETE SET NULL;

ALTER TABLE item_keranjang
    DROP CONSTRAINT IF EXISTS item_keranjang_id_paket_fkey;
ALTER TABLE item_keranjang
    ADD CONSTRAINT item_keranjang_id_paket_fkey
    FOREIGN KEY (id_paket) REFERENCES paket_harga(id_paket) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_pembayaran_pesanan_latest
    ON pembayaran (id_pesanan, id_pembayaran DESC);
CREATE INDEX IF NOT EXISTS idx_detail_pesanan_pesanan
    ON detail_pesanan (id_pesanan);
CREATE INDEX IF NOT EXISTS idx_riwayat_status_pesanan
    ON riwayat_status_pesanan (id_pesanan, waktu_ubah);
CREATE INDEX IF NOT EXISTS idx_pesanan_pelanggan
    ON pesanan (id_pelanggan);
CREATE INDEX IF NOT EXISTS idx_pesanan_status
    ON pesanan (status_pesanan);
CREATE INDEX IF NOT EXISTS idx_pesan_chat_percakapan
    ON pesan_chat (id_percakapan, waktu_kirim);
CREATE INDEX IF NOT EXISTS idx_alert_admin_percakapan
    ON alert_admin (id_percakapan);
CREATE INDEX IF NOT EXISTS idx_percakapan_web_eskalasi
    ON percakapan (kanal, status, waktu_mulai);
