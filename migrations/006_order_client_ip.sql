-- Simpan alamat IP pemesan di tabel pesanan agar admin dapat melihat & memblokir IP pemesan

ALTER TABLE pesanan
  ADD COLUMN IF NOT EXISTS ip_pemesan VARCHAR(64) NULL;

CREATE INDEX IF NOT EXISTS idx_pesanan_ip_pemesan ON pesanan (ip_pemesan);
