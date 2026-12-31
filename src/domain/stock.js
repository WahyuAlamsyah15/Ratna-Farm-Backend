// Satuan bulat 10 gram (1 kg = 100) agar perbandingan stok bebas selisih float
export function toCentiKg(kg) {
  return Math.round(Number(kg) * 100);
}

export function fromCentiKg(units) {
  return Number((units / 100).toFixed(2));
}

export function getSourceProductId(row) {
  return row.varian === 'MARINASI'
    ? Number(row.id_produk_sumber)
    : Number(row.id_produk);
}

export const PUBLIC_PRODUCT_SELECT = `
  SELECT p.id_produk, p.slug, p.nama, p.kategori, p.varian, p.harga_per_kg,
         p.stok_kg, p.foto_url, p.deskripsi, p.label, p.lama_po_hari,
         p.id_produk_sumber, p.status,
         s.varian AS sumber_varian,
         s.status AS sumber_status,
         s.stok_kg AS sumber_stok_kg
  FROM produk p
  LEFT JOIN produk s ON s.id_produk = p.id_produk_sumber
`;

export function isProductAvailable(row) {
  if (row.status !== 'AKTIF') return false;
  if (row.varian === 'MARINASI') {
    return Boolean(
      row.id_produk_sumber &&
        row.sumber_varian === 'SEGAR' &&
        row.sumber_status === 'AKTIF' &&
        toCentiKg(row.sumber_stok_kg) > 0
    );
  }
  return row.varian === 'SEGAR' && toCentiKg(row.stok_kg) > 0;
}

export function effectiveStockKg(row) {
  if (row.varian === 'MARINASI') {
    return row.sumber_varian === 'SEGAR' && row.sumber_status === 'AKTIF'
      ? Number(row.sumber_stok_kg)
      : 0;
  }
  return row.status === 'AKTIF' && row.stok_kg != null
    ? Number(row.stok_kg)
    : 0;
}

export function formatPublicProduct(row, paketHarga = []) {
  const availability = isProductAvailable(row) ? 'tersedia' : 'habis';
  const stokTersediaKg = effectiveStockKg(row);
  const {
    stok_kg: _stok,
    sumber_varian: _sv,
    sumber_status: _ss,
    sumber_stok_kg: _ssk,
    ...rest
  } = row;
  return {
    ...rest,
    stok_tersedia_kg: stokTersediaKg,
    availability,
    paket_harga: paketHarga,
  };
}

// Mengembalikan stok produk sumber untuk daftar pesanan di dalam transaksi aktif
export async function restoreOrderStock(client, orderIds) {
  if (!orderIds || orderIds.length === 0) return;
  const details = await client.query(
    `SELECT dp.jumlah_kg,
            CASE WHEN pr.varian = 'MARINASI' THEN pr.id_produk_sumber ELSE pr.id_produk END AS source_id
     FROM detail_pesanan dp
     JOIN produk pr ON pr.id_produk = dp.id_produk
     WHERE dp.id_pesanan = ANY($1::varchar[])`,
    [orderIds]
  );

  const restoreMap = new Map();
  for (const d of details.rows) {
    if (!d.source_id) continue;
    const sid = Number(d.source_id);
    restoreMap.set(sid, (restoreMap.get(sid) || 0) + toCentiKg(d.jumlah_kg));
  }

  const sortedIds = Array.from(restoreMap.keys()).sort((a, b) => a - b);
  if (sortedIds.length === 0) return;

  const locked = await client.query(
    `SELECT id_produk, stok_kg FROM produk
     WHERE id_produk = ANY($1::int[])
     ORDER BY id_produk ASC
     FOR UPDATE`,
    [sortedIds]
  );
  for (const prod of locked.rows) {
    const nextCenti =
      toCentiKg(prod.stok_kg) + restoreMap.get(Number(prod.id_produk));
    await client.query(
      `UPDATE produk SET stok_kg = $1, diperbarui_pada = NOW()
       WHERE id_produk = $2`,
      [fromCentiKg(nextCenti), prod.id_produk]
    );
  }
}

// Menandai pembayaran kedaluwarsa & membatalkan pesanan yang belum dibayar melewati batas waktu
export async function releaseExpiredOrders(db) {
  return db.withTransaction(async (client) => {
    const expired = await client.query(
      `SELECT p.id_pesanan
       FROM pesanan p
       WHERE p.status_pesanan = 'BARU'
         AND EXISTS (
           SELECT 1 FROM pembayaran pay
           WHERE pay.id_pesanan = p.id_pesanan
             AND pay.status_bayar IN ('BELUM_DIBAYAR', 'GAGAL')
             AND pay.kedaluwarsa_pada IS NOT NULL
             AND pay.kedaluwarsa_pada <= NOW()
         )
         AND NOT EXISTS (
           SELECT 1 FROM pembayaran p2
           WHERE p2.id_pesanan = p.id_pesanan
             AND (p2.status_bayar = 'TERBAYAR'
                  OR (p2.status_bayar IN ('BELUM_DIBAYAR', 'GAGAL')
                      AND p2.kedaluwarsa_pada > NOW())
                  OR (p2.status_bayar = 'BELUM_DIBAYAR'
                      AND p2.bukti_ref LIKE '/api/admin/uploads/bukti/%'))
         )
       FOR UPDATE OF p SKIP LOCKED`
    );
    if (expired.rows.length === 0) return 0;

    const orderIds = expired.rows.map((r) => r.id_pesanan);
    await restoreOrderStock(client, orderIds);

    await client.query(
      `UPDATE pembayaran
       SET status_bayar = 'GAGAL', diperbarui_pada = NOW()
       WHERE id_pesanan = ANY($1::varchar[]) AND status_bayar = 'BELUM_DIBAYAR'`,
      [orderIds]
    );
    await client.query(
      `UPDATE pesanan
       SET status_pesanan = 'DIBATALKAN', diperbarui_pada = NOW()
       WHERE id_pesanan = ANY($1::varchar[])`,
      [orderIds]
    );
    for (const id of orderIds) {
      await client.query(
        `INSERT INTO riwayat_status_pesanan
           (id_pesanan, status_lama, status_baru, id_admin_pengubah, waktu_ubah, catatan)
         VALUES ($1, 'BARU', 'DIBATALKAN', NULL, NOW(), 'Pembayaran kedaluwarsa.')`,
        [id]
      );
    }
    return orderIds.length;
  });
}
