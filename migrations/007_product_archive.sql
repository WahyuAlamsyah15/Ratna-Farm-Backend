-- Tambahkan status DIARSIPKAN pada produk agar produk yang punya riwayat pesanan
-- dapat diarsipkan (hilang dari katalog & daftar aktif) tanpa merusak detail_pesanan

ALTER TABLE produk DROP CONSTRAINT IF EXISTS produk_status_check;
ALTER TABLE produk
  ADD CONSTRAINT produk_status_check
  CHECK (status IN ('AKTIF', 'HABIS', 'DIARSIPKAN'));
