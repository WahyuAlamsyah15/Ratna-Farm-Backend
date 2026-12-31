-- Tabel blokir IP (otomatis dari 3x anomali maupun manual oleh admin)

CREATE TABLE IF NOT EXISTS ip_terblokir (
  ip VARCHAR(64) PRIMARY KEY,
  alasan VARCHAR(255) NOT NULL,
  sumber VARCHAR(20) NOT NULL DEFAULT 'MANUAL' CHECK (sumber IN ('MANUAL', 'OTOMATIS')),
  jumlah_anomali INTEGER NOT NULL DEFAULT 0,
  diblokir_pada TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  berakhir_pada TIMESTAMPTZ NULL,
  id_admin INTEGER NULL REFERENCES admin(id_admin) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_ip_terblokir_berakhir ON ip_terblokir (berakhir_pada);
