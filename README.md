# Ratna Farm — Backend API (`BE_V2`)

Backend REST API untuk aplikasi e-commerce, manajemen stok bioflok, pembayaran QRIS, dan chatbot WhatsApp Ratna Farm. Dibangun ringan memakai **Express 5**, **PostgreSQL (`pg`)**, dan **`bcryptjs`** (hanya 3 runtime dependency) agar hemat memori untuk deploy di VPS RAM 1 GB.

## Prasyarat

- **Node.js** `>= 22.0.0` (memanfaatkan `process.loadEnvFile` & `fetch` bawaan)
- **PostgreSQL** `>= 15` (lokal atau Supabase)
- *(Opsional)* **Docker & Docker Compose v2**
- *(Opsional)* **Evolution API v2** untuk notifikasi & chatbot WhatsApp otomatis

---

## 1. Instalasi & Konfigurasi Environment

```bash
npm install
cp .env.example .env
```

Lalu lengkapi file `.env`. Berikut seluruh variabel yang dibaca oleh `src/config.js`:

### Wajib Diisi

| Variabel | Contoh | Keterangan |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Alamat bind server (`0.0.0.0` agar bisa diakses Docker/LAN) |
| `PORT` | `8081` | Port HTTP backend |
| `CORS_ORIGIN` | `http://localhost:5173` | Origin frontend yang diizinkan |
| `APP_TIMEZONE` | `Asia/Jakarta` | Zona waktu laporan & estimasi pre-order |
| `TOKEN_TTL_HOURS` | `24` | Masa berlaku bearer token login (jam) |
| `PAYMENT_EXPIRE_MINUTES` | `30` | Batas waktu pembayaran QRIS sebelum kedaluwarsa (menit) |
| `DB_POOL_MAX` | `10` | Jumlah maksimal koneksi pool PostgreSQL |
| `DB_IDLE_TIMEOUT_MS` | `30000` | Timeout koneksi idle pool (ms) |
| `DATABASE_URL` | `postgres://postgres:pw@localhost:5432/ratna_farm` | URL koneksi Postgres (atau isi 5 variabel `DB_*` di bawah) |
| `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` | `localhost`, `5432`, `ratna_farm`, ... | Dipakai jika `DATABASE_URL` dikosongkan |
| `FARM_LAT`, `FARM_LNG` | `-6.275313`, `106.950688` | Koordinat kolam Ratna Farm (Jatikramat, Bekasi) |
| `ONGKIR_GRATIS_KM` | `4` | Batas jarak bebas ongkir (km) |
| `ONGKIR_BATAS_MOTOR_KG` | `5` | Batas berat tarif motor (kg) |
| `ONGKIR_TARIF_MOTOR` | `2000` | Tarif motor per km (Rp) |
| `ONGKIR_TARIF_MOBIL` | `3000` | Tarif mobil berpendingin per km (Rp) |
| `JABODETABEK_LAT_MIN`, `JABODETABEK_LAT_MAX` | `-6.85`, `-5.95` | Batas lintang wilayah layanan Jabodetabek |
| `JABODETABEK_LNG_MIN`, `JABODETABEK_LNG_MAX` | `106.3`, `107.25` | Batas bujur wilayah layanan Jabodetabek |

### Opsional

| Variabel | Keterangan |
| --- | --- |
| `DB_SSL` | Set `true` saat memakai PostgreSQL cloud/Supabase |
| `DB_SSL_REJECT_UNAUTHORIZED` | Default `true`; set `false` jika sertifikat self-signed |
| `UPLOAD_DIR` | Direktori simpan foto produk upload lokal (default `storage/uploads`) |
| `TRUST_PROXY` | Set `1` saat berjalan di belakang reverse proxy (Caddy/Nginx/ngrok) agar rate limiter membaca IP asli |
| `MAPBOX_TOKEN` | Token Mapbox Directions API untuk jarak tempuh rute (fallback Haversine jika kosong) |
| `MIDTRANS_SERVER_KEY`, `MIDTRANS_API_URL` | Kredensial & endpoint Midtrans Core API untuk QRIS live |
| `EVOLUTION_API_URL`, `EVOLUTION_API_KEY`, `EVOLUTION_INSTANCE` | Koneksi ke instance Evolution API v2 untuk bot WA, OTP & notifikasi |
| `EVOLUTION_WEBHOOK_SECRET` | Secret validasi webhook `POST /api/chatbot/whatsapp/webhook` |
| `WA_ADMIN_PHONE` | Nomor WA admin tujuan alert calon mitra (format `628...`) |
| `WA_WEBHOOK_URL`, `WA_API_TOKEN`, `WA_VERIFY_TOKEN` | Fallback webhook WA generik / Meta Cloud API |

> **Catatan Docker lokal:** jika `BE_V2` dijalankan di dalam container Docker sedangkan PostgreSQL atau Evolution API berada di host Windows/Linux, ganti `localhost` menjadi `host.docker.internal` pada `DATABASE_URL`/`DB_HOST` dan `EVOLUTION_API_URL`.

---

## 2. Migrasi & Struktur Database

Pastikan database PostgreSQL (mis. `ratna_farm`) sudah dibuat, lalu jalankan:

```bash
npm run migrate
```

Script `migrations/run.js` mengeksekusi seluruh file `.sql` secara berurutan di dalam transaksi dan mencatat progresnya di tabel `schema_migrations`:

1. `migrations/001_init.sql` — Membuat 16 tabel inti (15 tabel domain + `personal_access_tokens`).
2. `migrations/002_constraints.sql` — Menambah unique index `(id_produk, berat_kg)` pada `paket_harga`.
3. `migrations/003_pelanggan_activity.sql` — Menambah kolom `terakhir_aktif_pada` + index pada `pelanggan` (untuk auto-hapus akun tidak aktif 90 hari).
4. `migrations/004_fk_and_indexes.sql` — Menyelaraskan perilaku FK `id_paket` (`ON DELETE SET NULL` di `detail_pesanan`, `ON DELETE CASCADE` di `item_keranjang`) dan menambah index pada kolom query utama.

### Daftar Tabel Database

| No | Tabel | Fungsi Utama | Relasi Kunci |
| --- | --- | --- | --- |
| 1 | `personal_access_tokens` | Token bearer login admin & pelanggan (kompatibel Sanctum) | `tokenable_type` + `tokenable_id` |
| 2 | `admin` | Akun pengelola (peran: `Admin`, `CEO`, `Staf Marketing`) | Direferensikan oleh `riwayat_status_pesanan`, `alert_admin` |
| 3 | `pelanggan` | Akun pembeli opsional + `terakhir_aktif_pada` (auto-purge 90 hari) | Direferensikan oleh `keranjang`, `pesanan`, `percakapan` |
| 4 | `produk` | Katalog ikan `SEGAR` (punya `stok_kg`) & `MARINASI` (ikut stok sumber, pre-order) | Self-FK `id_produk_sumber → produk` |
| 5 | `paket_harga` | Paket harga `ECERAN` / `GROSIR` per produk, unik `(id_produk, berat_kg)` | `id_produk → produk` (`CASCADE`) |
| 6 | `keranjang` | Sesi keranjang belanja publik (`session_id` UUID) atau terhubung pelanggan | `id_pelanggan → pelanggan` |
| 7 | `item_keranjang` | Item per keranjang, unik `(id_keranjang, id_produk, COALESCE(id_paket, 0))` | `id_keranjang` (`CASCADE`), `id_produk`, `id_paket` (`CASCADE`) |
| 8 | `pesanan` | Header transaksi (`RF-YYYYMMDD-XXXXXX`), ongkir, total, status, pre-order | `id_pelanggan → pelanggan` |
| 9 | `detail_pesanan` | Rincian item pesanan (menyimpan snapshot `harga_satuan` & `subtotal`) | `id_pesanan` (`CASCADE`), `id_produk`, `id_paket` (`SET NULL`) |
| 10 | `pembayaran` | Transaksi & percobaan bayar ulang QRIS (`BELUM_DIBAYAR`/`TERBAYAR`/`GAGAL`/`DIKEMBALIKAN`) | `id_pesanan → pesanan` |
| 11 | `alamat_pengiriman` | Alamat & koordinat GPS untuk pesanan `DIANTAR` | `id_pesanan → pesanan` (`UNIQUE`, `CASCADE`) |
| 12 | `riwayat_status_pesanan` | Jejak perubahan status pesanan beserta catatan & admin pengubah | `id_pesanan` (`CASCADE`), `id_admin_pengubah → admin` |
| 13 | `basis_pengetahuan` | Daftar FAQ aktif untuk chatbot website & WhatsApp | — |
| 14 | `percakapan` | Sesi percakapan chatbot dari kanal `WEBSITE` atau `WHATSAPP` | `id_pelanggan → pelanggan` |
| 15 | `pesan_chat` | Isi pesan masuk/keluar antara calon mitra dan chatbot | `id_percakapan → percakapan` (`CASCADE`) |
| 16 | `alert_admin` | Eskalasi pertanyaan belum terjawab / minta dihubungi admin | `id_percakapan → percakapan`, `id_admin_penindak → admin` |
| — | `schema_migrations` | Catatan internal migrasi yang sudah dijalankan (`migrations/run.js`) | — |

### Mengisi Data Dummy (Seeder)

Untuk keperluan development & testing, jalankan seeder setelah `npm run migrate` (aman dijalankan berulang kali / idempoten):

```bash
# Lokal
npm run seed

# Lewat Docker
docker compose run --rm be npm run seed
```

Data dummy yang otomatis dibuat oleh `migrations/seed.js`:
- **Akun Admin (`/admin/login`):** `admin` / `admin123` (`CEO`) dan `marketing` / `marketing123` (`Staf Marketing`).
- **Akun Pelanggan (`/masuk`):** `budi@example.com` / `password123` dan `siti@example.com` / `password123`.
- **Produk & Paket Harga:** 5 produk katalog (3 ikan segar + 2 varian marinasi) beserta paket eceran/grosir.
- **6 Kode Pesanan Dummy (untuk tes `/lacak-pesanan`, bot WA, & laporan admin):**
  - `RF-20261225-DEMO01` — `SELESAI` / `TERBAYAR`
  - `RF-TEST-BARU` — `BARU` / `BELUM_DIBAYAR`
  - `RF-TEST-GAGAL` — `BARU` / `GAGAL` (tes tombol Bayar Ulang)
  - `RF-TEST-PROSES` — `DIPROSES` / `TERBAYAR` (Pre-Order marinasi)
  - `RF-TEST-KIRIM` — `DIKIRIM_SIAP_DIAMBIL` / `TERBAYAR`
  - `RF-TEST-BATAL` — `DIBATALKAN` / `GAGAL`
- **FAQ & Alert Mitra:** 5 FAQ aktif + 2 contoh alert calon mitra di `/admin/alert`.

> **Keamanan produksi:** jangan jalankan `npm run seed` di database produksi, atau segera ganti password akun `admin` & `marketing`.

### Membuat Akun Admin Manual (Produksi)

Buat hash password dengan `bcryptjs`:

```bash
node -e "import('bcryptjs').then(async b => console.log(await b.default.hash('password_admin_anda', 10)))"
```

Lalu jalankan SQL berikut di PostgreSQL (ganti `<HASH_BCRYPT>` dengan output di atas):

```sql
INSERT INTO admin (nama, username, password_hash, peran)
VALUES ('Admin Ratna Farm', 'admin', '<HASH_BCRYPT>', 'CEO')
ON CONFLICT (username) DO NOTHING;
```

---

## 3. Cara Menjalankan

### A. Menjalankan Lokal (Tanpa Docker)

```bash
# Mode development (auto-reload saat file berubah)
npm run dev

# Mode produksi
npm start
```

Verifikasi server aktif di `http://localhost:8081/up` (mengembalikan `{"ok":true}`).

### B. Menjalankan dengan Docker

```bash
# Build & jalankan di background
docker compose up -d --build

# Jalankan migrasi database dari dalam container
docker compose run --rm be npm run migrate

# Pantau log
docker compose logs -f be

# Hentikan container
docker compose down
```

Foto produk yang diunggah lewat admin disimpan pada volume Docker persisten `ratna_farm_uploads` (`/app/storage/uploads`).

---

## 4. Dokumentasi API (Swagger UI)

Setelah server `BE_V2` berjalan (baik lokal maupun Docker), buka dokumentasi interaktif seluruh endpoint di browser:

- **Swagger UI:** `http://localhost:8081/api/docs`
- **OpenAPI 3.0.3 JSON:** `http://localhost:8081/api/docs.json` *(bisa langsung di-import ke Postman / Insomnia / Bruno)*

### Cara Menguji Endpoint Terproteksi di Swagger
1. Jalankan `POST /api/login` (untuk admin) atau `POST /api/customer/login` (untuk pelanggan) lewat tombol **Try it out**.
2. Salin nilai `data.token` dari response.
3. Klik tombol **Authorize** di kanan atas halaman `/api/docs`, tempel token tersebut (tanpa menulis `Bearer `), lalu klik **Authorize**.
4. Semua endpoint yang membutuhkan autentikasi kini bisa langsung diuji dari Swagger UI.

---

## 5. Pengujian

Menjalankan seluruh unit & integration test (menggunakan fake DB in-memory, tidak menyentuh database lokal):

```bash
npm test
```

---

## 6. Integrasi Webhook WhatsApp (Evolution API v2)

Di dashboard Evolution API → **Events → Webhook**:

- **Enabled:** ON
- **URL:**
  - Lokal (Evolution API di Docker, `BE_V2` di host/Docker): `http://host.docker.internal:8081/api/chatbot/whatsapp/webhook?secret=<EVOLUTION_WEBHOOK_SECRET>`
  - Produksi (VPS): `https://api.domain-anda.com/api/chatbot/whatsapp/webhook?secret=<EVOLUTION_WEBHOOK_SECRET>`
- **Webhook by Events / Base64:** OFF
- **Events:** aktifkan **`MESSAGES_UPSERT`** saja lalu klik **Save**.

---

## Ringkasan Endpoint Utama

- **Kesehatan:** `GET /up`
- **Produk & Upload:** `GET /api/products`, `GET /api/products/:id`, `GET /api/uploads/produk/:filename`, CRUD `/api/admin/products`, `POST /api/admin/products/upload`
- **Keranjang & Checkout:** `GET/POST /api/cart`, `PUT/DELETE /api/cart/:cartItem`, `POST /api/ongkir/hitung`, `POST /api/checkout`, `GET /api/orders/:id_pesanan`, `POST /api/orders/:id_pesanan/cancel`
- **Pembayaran QRIS:** `POST /api/payments/:id_pesanan/qris`, `GET /api/payments/:id_pesanan/status`, `POST /api/payments/webhook`
- **Auth Pelanggan (OTP WA):** `POST /api/customer/register/otp`, `POST /api/customer/register`, `POST /api/customer/login`, `POST /api/customer/logout`, `GET /api/customer/me`, `GET /api/customer/orders`, `POST /api/customer/forgot-password/otp`, `POST /api/customer/forgot-password/reset`
- **Auth & Operasi Admin:** `POST /api/login`, `POST /api/logout`, `GET /api/user`, `GET /api/admin/orders`, `PUT /api/admin/orders/:id/status`, `GET /api/admin/reports`
- **Chatbot & FAQ:** `GET /api/faq`, `POST /api/chatbot/message`, `POST /api/chatbot/escalate`, `GET/POST /api/chatbot/whatsapp/webhook`, CRUD `/api/admin/faq`, `GET /api/admin/alerts`, `PUT /api/admin/alerts/:id/follow-up`
