# Ratna Farm — Evolution API v2 (WhatsApp Bot)

Setup Docker ringan **Evolution API v2.3.7 + PostgreSQL 15** untuk menjalankan notifikasi pesanan, OTP WhatsApp, dan chatbot Ratna Farm tanpa n8n.

> **Catatan:** Branch `develop-weebhook` hanya berisi konfigurasi Evolution API (`docker-compose.yml` & `README.md`). Jangan merge branch ini ke `main` atau `develop`.

---

## Prasyarat

- **Docker Desktop** (Windows/macOS) atau **Docker Engine + Docker Compose v2** (Linux)
- Backend **`BE_V2`** berjalan di port `8081` (`HOST=0.0.0.0`, `PORT=8081`)

---

## 1. Ambil Branch & Konfigurasi

```bash
git clone -b develop-weebhook --single-branch https://github.com/WahyuAlamsyah15/Ratna-Farm-Backend.git evolution_api
cd evolution_api
```

Secara default `docker-compose.yml` bisa langsung dijalankan untuk tes lokal. Untuk keamanan (terutama di VPS), ganti nilai `AUTHENTICATION_API_KEY` dan `POSTGRES_PASSWORD` — atau buat file `.env` di folder yang sama (tidak perlu di-commit):

```env
EVOLUTION_PORT=8080
EVOLUTION_SERVER_URL=http://localhost:8080
EVOLUTION_API_KEY=isi-api-key-rahasia-anda
EVOLUTION_DB_USER=evolution
EVOLUTION_DB_PASSWORD=isi-password-db-anda
EVOLUTION_DB_NAME=evolution_api
```

---

## 2. Cara Menjalankan

```bash
# Jalankan container di background
docker compose up -d

# Cek status container
docker compose ps

# Lihat log Evolution API
docker compose logs -f evolution-api

# Hentikan container
docker compose down
```

---

## 3. Hubungkan WhatsApp & Webhook ke `BE_V2`

1. Buka dashboard Evolution API di browser: **`http://localhost:8080/manager`**
2. Masukkan **`EVOLUTION_API_KEY`** (nilai default di `docker-compose.yml`: `ganti-dengan-api-key-anda`, atau nilai yang kamu set di `.env`).
3. Klik **Create Instance**, beri nama (contoh: `ratna_farm`), lalu klik **Get QR Code** dan scan dari WhatsApp di HP (**Perangkat Tertaut**).
4. Buka menu **Events → Webhook** pada instance tersebut:
   - **Enabled:** ON
   - **URL:**
     ```text
     http://host.docker.internal:8081/api/chatbot/whatsapp/webhook?secret=ISI_EVOLUTION_WEBHOOK_SECRET
     ```
     *(Gunakan `host.docker.internal` agar container Evolution API bisa menghubungi `BE_V2` di laptop/VPS. Untuk produksi HTTPS, ganti menjadi `https://api.domain-anda.com/api/chatbot/whatsapp/webhook?secret=...`.)*
   - **Webhook by Events:** OFF
   - **Webhook Base64:** OFF
   - **Events:** aktifkan **`MESSAGES_UPSERT`** saja, lalu klik **Save**.
5. Lengkapi konfigurasi berikut di **`BE_V2/.env`**, lalu restart `BE_V2`:
   ```env
   # Gunakan http://localhost:8080 jika BE_V2 jalan lokal di Windows,
   # atau http://host.docker.internal:8080 jika BE_V2 jalan di dalam Docker
   EVOLUTION_API_URL=http://localhost:8080
   EVOLUTION_API_KEY=sama-dengan-api-key-evolution
   EVOLUTION_INSTANCE=ratna_farm
   EVOLUTION_WEBHOOK_SECRET=sama-dengan-query-secret-webhook
   WA_ADMIN_PHONE=6281234567890
   ```
