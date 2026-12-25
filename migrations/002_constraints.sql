-- Menyelaraskan constraint unik paket_harga sesuai erd_ratna_farm_final.drawio
CREATE UNIQUE INDEX IF NOT EXISTS idx_paket_harga_produk_berat
    ON paket_harga (id_produk, berat_kg);
