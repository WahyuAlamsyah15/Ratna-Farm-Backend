const jsonBody = (schema, example) => ({
  required: true,
  content: {
    'application/json': {
      schema,
      ...(example ? { example } : {}),
    },
  },
});

const okResp = (description = 'Berhasil') => ({
  200: { description },
});

const authAdmin = [{ bearerAuth: [] }];
const authCustomer = [{ bearerAuth: [] }];
const cartSessionParam = {
  name: 'X-Cart-Session',
  in: 'header',
  required: false,
  description: 'UUID sesi keranjang belanja',
  schema: { type: 'string', format: 'uuid' },
};

export function createOpenApiSpec(serverUrl = 'http://localhost:8081') {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Ratna Farm Backend API',
      version: '2.0.0',
      description:
        'REST API e-commerce ikan nila bioflok Ratna Farm, pembayaran QRIS Midtrans, autentikasi OTP WhatsApp, dan chatbot Evolution API v2.',
    },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Bearer token dari POST /api/login (admin) atau POST /api/customer/login (pelanggan)',
        },
      },
      schemas: {
        PaketHargaInput: {
          type: 'object',
          required: ['jenis', 'berat_kg', 'harga_paket'],
          properties: {
            jenis: { type: 'string', enum: ['ECERAN', 'GROSIR'] },
            berat_kg: { type: 'number', minimum: 1, example: 20 },
            harga_paket: { type: 'number', minimum: 1, example: 660000 },
          },
        },
        ProductInput: {
          type: 'object',
          required: ['nama', 'kategori', 'varian', 'harga_per_kg', 'status', 'lama_po_hari'],
          properties: {
            nama: { type: 'string', maxLength: 100, example: 'Ikan Nila Merah Fresh' },
            slug: { type: 'string', maxLength: 120, example: 'nila-merah-fresh' },
            kategori: { type: 'string', maxLength: 50, example: 'fresh' },
            varian: { type: 'string', enum: ['SEGAR', 'MARINASI'] },
            harga_per_kg: { type: 'number', minimum: 0, example: 35000 },
            stok_kg: { type: 'number', nullable: true, example: 50 },
            foto_url: { type: 'string', maxLength: 255, example: '/api/uploads/produk/produk-uuid.jpg' },
            deskripsi: { type: 'string', example: 'Ikan nila segar dari kolam bioflok.' },
            status: { type: 'string', enum: ['AKTIF', 'HABIS', 'DIARSIPKAN'] },
            label: { type: 'string', nullable: true, maxLength: 50, example: 'Paling Laris' },
            lama_po_hari: { type: 'integer', minimum: 0, example: 0 },
            id_produk_sumber: { type: 'integer', nullable: true, example: null },
            paket_harga: {
              type: 'array',
              items: { $ref: '#/components/schemas/PaketHargaInput' },
            },
          },
        },
      },
    },
    paths: {
      '/up': {
        get: {
          tags: ['Health'],
          summary: 'Cek kesehatan server',
          responses: okResp('Server aktif ({ ok: true })'),
        },
      },

      // ===== Auth Admin =====
      '/api/login': {
        post: {
          tags: ['Auth Admin'],
          summary: 'Login admin',
          requestBody: jsonBody(
            {
              type: 'object',
              required: ['username', 'password'],
              properties: {
                username: { type: 'string', example: 'admin' },
                password: { type: 'string', example: 'password123' },
              },
            }
          ),
          responses: { 200: { description: 'Token & profil admin' }, 401: { description: 'Kredensial salah' }, 429: { description: 'Rate limited' } },
        },
      },
      '/api/logout': {
        post: {
          tags: ['Auth Admin'],
          summary: 'Logout admin (hapus token aktif)',
          security: authAdmin,
          responses: { 200: { description: 'Logout berhasil' }, 401: { description: 'Unauthenticated' } },
        },
      },
      '/api/user': {
        get: {
          tags: ['Auth Admin'],
          summary: 'Profil admin yang sedang login',
          security: authAdmin,
          responses: { 200: { description: 'Data admin' }, 401: { description: 'Unauthenticated' } },
        },
      },

      // ===== Auth Pelanggan =====
      '/api/customer/register/otp': {
        post: {
          tags: ['Auth Pelanggan'],
          summary: 'Kirim kode OTP 6 digit ke WhatsApp untuk registrasi',
          description: 'Rate limited per IP (5x/15 menit), cooldown 5 menit per nomor, maks 2x tanpa verifikasi per 24 jam.',
          requestBody: jsonBody({
            type: 'object',
            required: ['nama', 'email', 'no_whatsapp', 'password'],
            properties: {
              nama: { type: 'string', example: 'Budi Santoso' },
              email: { type: 'string', format: 'email', example: 'budi@example.com' },
              no_whatsapp: { type: 'string', example: '+628123456789' },
              password: { type: 'string', minLength: 8, example: 'password123' },
            },
          }),
          responses: { 200: { description: 'OTP terkirim ke WA' }, 422: { description: 'Validasi / email sudah terdaftar' }, 429: { description: 'Cooldown / rate limited' }, 503: { description: 'Gagal kirim WA' } },
        },
      },
      '/api/customer/register': {
        post: {
          tags: ['Auth Pelanggan'],
          summary: 'Registrasi akun pelanggan dengan verifikasi OTP WA',
          requestBody: jsonBody({
            type: 'object',
            required: ['nama', 'email', 'no_whatsapp', 'password', 'otp'],
            properties: {
              nama: { type: 'string', example: 'Budi Santoso' },
              email: { type: 'string', format: 'email', example: 'budi@example.com' },
              no_whatsapp: { type: 'string', example: '+628123456789' },
              password: { type: 'string', minLength: 8, example: 'password123' },
              otp: { type: 'string', pattern: '^\\d{6}$', example: '123456' },
            },
          }),
          responses: { 201: { description: 'Akun pelanggan berhasil dibuat' }, 422: { description: 'OTP salah / kedaluwarsa / validasi gagal' } },
        },
      },
      '/api/customer/forgot-password/otp': {
        post: {
          tags: ['Auth Pelanggan'],
          summary: 'Kirim kode OTP reset password ke WhatsApp terdaftar',
          requestBody: jsonBody({
            type: 'object',
            required: ['email'],
            properties: {
              email: { type: 'string', format: 'email', example: 'budi@example.com' },
            },
          }),
          responses: { 200: { description: 'OTP terkirim (mengembalikan nomor WA tersamar)' }, 404: { description: 'Email tidak terdaftar' }, 429: { description: 'Cooldown / rate limited' } },
        },
      },
      '/api/customer/forgot-password/reset': {
        post: {
          tags: ['Auth Pelanggan'],
          summary: 'Atur ulang password pelanggan dengan OTP WA (mencabut semua token lama)',
          requestBody: jsonBody({
            type: 'object',
            required: ['email', 'otp', 'password'],
            properties: {
              email: { type: 'string', format: 'email', example: 'budi@example.com' },
              otp: { type: 'string', pattern: '^\\d{6}$', example: '123456' },
              password: { type: 'string', minLength: 8, example: 'passwordBaru123' },
            },
          }),
          responses: { 200: { description: 'Password diperbarui' }, 422: { description: 'OTP salah / kedaluwarsa' } },
        },
      },
      '/api/customer/login': {
        post: {
          tags: ['Auth Pelanggan'],
          summary: 'Login pelanggan',
          requestBody: jsonBody({
            type: 'object',
            required: ['email', 'password'],
            properties: {
              email: { type: 'string', format: 'email', example: 'budi@example.com' },
              password: { type: 'string', example: 'password123' },
            },
          }),
          responses: { 200: { description: 'Token & profil pelanggan' }, 401: { description: 'Email atau password salah' } },
        },
      },
      '/api/customer/logout': {
        post: {
          tags: ['Auth Pelanggan'],
          summary: 'Logout pelanggan',
          security: authCustomer,
          responses: { 200: { description: 'Logout berhasil' }, 401: { description: 'Unauthenticated' } },
        },
      },
      '/api/customer/me': {
        get: {
          tags: ['Auth Pelanggan'],
          summary: 'Profil pelanggan yang sedang login',
          security: authCustomer,
          responses: { 200: { description: 'Profil pelanggan' }, 401: { description: 'Unauthenticated' } },
        },
      },
      '/api/customer/orders': {
        get: {
          tags: ['Auth Pelanggan'],
          summary: 'Riwayat pesanan pelanggan yang sedang login',
          security: authCustomer,
          responses: { 200: { description: 'Daftar pesanan pelanggan' }, 401: { description: 'Unauthenticated' } },
        },
      },

      // ===== Produk & Upload =====
      '/api/products': {
        get: {
          tags: ['Produk'],
          summary: 'Daftar katalog produk aktif beserta stok tersedia & paket harga',
          responses: okResp('Daftar produk'),
        },
      },
      '/api/products/{id}': {
        get: {
          tags: ['Produk'],
          summary: 'Detail produk publik berdasarkan ID numerik atau slug',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' }, example: 'nila-merah-fresh' },
          ],
          responses: { 200: { description: 'Detail produk' }, 404: { description: 'Produk tidak ditemukan' } },
        },
      },
      '/api/uploads/produk/{filename}': {
        get: {
          tags: ['Produk'],
          summary: 'Ambil file foto produk yang diunggah lokal',
          parameters: [
            { name: 'filename', in: 'path', required: true, schema: { type: 'string' }, example: 'produk-uuid.jpg' },
          ],
          responses: { 200: { description: 'Binary gambar (image/jpeg, image/png, atau image/webp)' }, 404: { description: 'File tidak ditemukan' } },
        },
      },
      '/api/admin/products': {
        get: {
          tags: ['Admin Produk'],
          summary: 'Daftar seluruh produk (termasuk HABIS) untuk admin',
          security: authAdmin,
          responses: okResp('Daftar produk admin'),
        },
        post: {
          tags: ['Admin Produk'],
          summary: 'Tambah produk baru beserta paket harga',
          security: authAdmin,
          requestBody: jsonBody({ $ref: '#/components/schemas/ProductInput' }),
          responses: { 201: { description: 'Produk berhasil ditambahkan' }, 422: { description: 'Validasi gagal' } },
        },
      },
      '/api/admin/products/{product}': {
        put: {
          tags: ['Admin Produk'],
          summary: 'Ubah produk, stok, status, dan paket harga (upsert)',
          security: authAdmin,
          parameters: [
            { name: 'product', in: 'path', required: true, schema: { type: 'integer' }, example: 1 },
          ],
          requestBody: jsonBody({ $ref: '#/components/schemas/ProductInput' }),
          responses: { 200: { description: 'Produk berhasil diperbarui' }, 404: { description: 'Produk tidak ditemukan' }, 422: { description: 'Validasi gagal' } },
        },
        delete: {
          tags: ['Admin Produk'],
          summary: 'Hapus produk (otomatis pindah ke DIARSIPKAN jika punya riwayat pesanan; tolak jika sumber marinasi aktif)',
          security: authAdmin,
          parameters: [
            { name: 'product', in: 'path', required: true, schema: { type: 'integer' }, example: 1 },
          ],
          responses: { 200: { description: 'Produk dihapus / dinonaktifkan' }, 404: { description: 'Tidak ditemukan' }, 422: { description: 'Masih jadi sumber produk marinasi' } },
        },
      },
      '/api/admin/products/upload': {
        post: {
          tags: ['Admin Produk'],
          summary: 'Unggah foto produk lokal (JPG/PNG/WebP maks 3 MB, validasi magic bytes)',
          security: authAdmin,
          requestBody: {
            required: true,
            content: {
              'image/jpeg': { schema: { type: 'string', format: 'binary' } },
              'image/png': { schema: { type: 'string', format: 'binary' } },
              'image/webp': { schema: { type: 'string', format: 'binary' } },
            },
          },
          responses: { 201: { description: 'Mengembalikan foto_url (/api/uploads/produk/...)' }, 413: { description: 'Melebihi 3 MB' }, 422: { description: 'Bukan file gambar valid' } },
        },
      },

      // ===== Keranjang =====
      '/api/cart': {
        get: {
          tags: ['Keranjang'],
          summary: 'Ambil isi keranjang berdasarkan X-Cart-Session',
          parameters: [cartSessionParam],
          responses: okResp('Isi keranjang & subtotal'),
        },
        post: {
          tags: ['Keranjang'],
          summary: 'Tambah produk ke keranjang (minimal 1 kg, kelipatan 0,5 kg)',
          parameters: [cartSessionParam],
          requestBody: jsonBody({
            type: 'object',
            required: ['jumlah_kg'],
            properties: {
              id_produk: { type: 'integer', example: 1 },
              slug: { type: 'string', example: 'nila-merah-fresh' },
              id_paket: { type: 'integer', nullable: true, example: 1 },
              jumlah_kg: { type: 'number', minimum: 1, example: 2 },
            },
          }),
          responses: { 200: { description: 'Keranjang diperbarui' }, 422: { description: 'Stok kurang / validasi gagal' } },
        },
      },
      '/api/cart/{cartItem}': {
        put: {
          tags: ['Keranjang'],
          summary: 'Ubah jumlah_kg atau ganti id_paket item keranjang',
          parameters: [
            { ...cartSessionParam, required: true },
            { name: 'cartItem', in: 'path', required: true, schema: { type: 'integer' }, example: 1 },
          ],
          requestBody: jsonBody({
            type: 'object',
            required: ['jumlah_kg'],
            properties: {
              jumlah_kg: { type: 'number', minimum: 1, example: 20 },
              id_paket: { type: 'integer', nullable: true, example: 1 },
            },
          }),
          responses: { 200: { description: 'Item diperbarui' }, 404: { description: 'Item tidak ditemukan' }, 422: { description: 'Stok kurang / paket tidak valid' } },
        },
        delete: {
          tags: ['Keranjang'],
          summary: 'Hapus item dari keranjang',
          parameters: [
            { ...cartSessionParam, required: true },
            { name: 'cartItem', in: 'path', required: true, schema: { type: 'integer' }, example: 1 },
          ],
          responses: { 200: { description: 'Item dihapus' }, 404: { description: 'Item tidak ditemukan' } },
        },
      },

      // ===== Ongkir, Checkout & Pesanan =====
      '/api/ongkir/hitung': {
        post: {
          tags: ['Checkout & Pesanan'],
          summary: 'Hitung jarak (Mapbox Directions / Haversine) & estimasi ongkir',
          requestBody: jsonBody({
            type: 'object',
            required: ['metode_terima', 'berat_kg'],
            properties: {
              metode_terima: { type: 'string', enum: ['DIANTAR', 'AMBIL_SENDIRI'] },
              berat_kg: { type: 'number', example: 3.5 },
              lat: { type: 'number', example: -6.24 },
              lng: { type: 'number', example: 106.85 },
            },
          }),
          responses: { 200: { description: 'Hasil perhitungan ongkir' }, 422: { description: 'Di luar area Jabodetabek / input tidak valid' } },
        },
      },
      '/api/checkout/otp': {
        post: {
          tags: ['Checkout & Pesanan'],
          summary: 'Kirim kode OTP 6 digit ke WhatsApp untuk verifikasi checkout tanpa login',
          description: 'Cooldown 5 menit per nomor, maks 2x tanpa verifikasi per 24 jam, rate limit 5x/15 menit per IP.',
          requestBody: jsonBody({
            type: 'object',
            required: ['nama_penerima', 'no_kontak'],
            properties: {
              nama_penerima: { type: 'string', example: 'Budi Santoso' },
              no_kontak: { type: 'string', example: '+628123456789' },
            },
          }),
          responses: { 200: { description: 'OTP terkirim ke WA' }, 422: { description: 'Validasi gagal' }, 429: { description: 'Cooldown / batas harian / rate limited' }, 503: { description: 'Gagal kirim WA' } },
        },
      },
      '/api/checkout': {
        post: {
          tags: ['Checkout & Pesanan'],
          summary: 'Buat pesanan baru (pelanggan login bebas OTP; guest wajib kode OTP WA 6 digit)',
          parameters: [cartSessionParam],
          requestBody: jsonBody({
            type: 'object',
            required: ['nama_penerima', 'no_kontak', 'metode_terima'],
            properties: {
              nama_penerima: { type: 'string', example: 'Budi Santoso' },
              no_kontak: { type: 'string', example: '+628123456789' },
              otp: { type: 'string', pattern: '^\\d{6}$', description: 'Wajib diisi jika checkout tanpa login', example: '123456' },
              metode_terima: { type: 'string', enum: ['DIANTAR', 'AMBIL_SENDIRI'] },
              alamat_lengkap: { type: 'string', example: 'Jl. Melawai No. 5' },
              kota_kabupaten: { type: 'string', example: 'Jakarta Selatan' },
              kode_pos: { type: 'string', pattern: '^\\d{5}$', example: '12160' },
              latitude: { type: 'number', example: -6.24 },
              longitude: { type: 'number', example: 106.85 },
              catatan: { type: 'string', nullable: true, example: 'Bersihkan isi perut' },
              metode: { type: 'string', enum: ['QRIS'], default: 'QRIS' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id_produk: { type: 'integer' },
                    slug: { type: 'string', example: 'nila-merah-fresh' },
                    id_paket: { type: 'integer', nullable: true },
                    jumlah_kg: { type: 'number', minimum: 1, example: 2 },
                  },
                },
              },
            },
          }),
          responses: { 201: { description: 'Pesanan berhasil dibuat' }, 422: { description: 'Validasi / stok kurang / di luar Jabodetabek' } },
        },
      },
      '/api/orders/{id_pesanan}': {
        get: {
          tags: ['Checkout & Pesanan'],
          summary: 'Lacak detail & status pesanan publik',
          parameters: [
            { name: 'id_pesanan', in: 'path', required: true, schema: { type: 'string' }, example: 'RF-20261225-DEMO01' },
          ],
          responses: { 200: { description: 'Detail pesanan' }, 404: { description: 'Pesanan tidak ditemukan' } },
        },
      },
      '/api/orders/{id_pesanan}/cancel': {
        post: {
          tags: ['Checkout & Pesanan'],
          summary: 'Batalkan pesanan yang belum dibayar dan kembalikan stok',
          parameters: [
            { name: 'id_pesanan', in: 'path', required: true, schema: { type: 'string' }, example: 'RF-20261225-DEMO01' },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: { type: 'object', properties: { catatan: { type: 'string' } } },
              },
            },
          },
          responses: { 200: { description: 'Pesanan dibatalkan & stok dikembalikan' }, 404: { description: 'Tidak ditemukan' }, 422: { description: 'Sudah dibayar / diproses' } },
        },
      },

      // ===== Pembayaran QRIS =====
      '/api/payments/{id_pesanan}/qris': {
        post: {
          tags: ['Pembayaran'],
          summary: 'Buat QRIS baru atau Bayar Ulang (Midtrans dinamis atau QRIS Statis)',
          parameters: [
            { name: 'id_pesanan', in: 'path', required: true, schema: { type: 'string' }, example: 'RF-20261225-DEMO01' },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: { type: 'object', properties: { force_new: { type: 'boolean', default: false } } },
              },
            },
          },
          responses: { 200: { description: 'QRIS aktif digunakan ulang' }, 201: { description: 'QRIS baru dibuat' }, 409: { description: 'Sudah terbayar / bukti sedang diverifikasi' } },
        },
      },
      '/api/payments/{id_pesanan}/proof': {
        post: {
          tags: ['Pembayaran'],
          summary: 'Unggah foto bukti transfer QRIS statis (JPG/PNG/WebP maks 3 MB, wajib header X-Order-Contact)',
          parameters: [
            { name: 'id_pesanan', in: 'path', required: true, schema: { type: 'string' }, example: 'RF-20261225-DEMO01' },
            { name: 'X-Order-Contact', in: 'header', required: true, schema: { type: 'string' }, description: 'Nomor WhatsApp pemesan untuk verifikasi kepemilikan' },
          ],
          requestBody: {
            required: true,
            content: {
              'image/jpeg': { schema: { type: 'string', format: 'binary' } },
              'image/png': { schema: { type: 'string', format: 'binary' } },
              'image/webp': { schema: { type: 'string', format: 'binary' } },
            },
          },
          responses: { 200: { description: 'Bukti diterima & diteruskan ke WA admin dan pembeli' }, 403: { description: 'Nomor WA tidak cocok' }, 409: { description: 'Bukti sudah diunggah / sudah terbayar' }, 422: { description: 'Bukan file gambar valid' } },
        },
      },
      '/api/admin/uploads/bukti/{filename}': {
        get: {
          tags: ['Admin Pesanan & Laporan'],
          summary: 'Ambil file foto bukti transfer pelanggan (khusus admin)',
          security: authAdmin,
          parameters: [
            { name: 'filename', in: 'path', required: true, schema: { type: 'string' }, example: 'bukti-uuid.jpg' },
          ],
          responses: { 200: { description: 'Binary gambar bukti transfer' }, 401: { description: 'Unauthenticated' }, 404: { description: 'File tidak ditemukan' } },
        },
      },
      '/api/admin/orders/{id_pesanan}/payment': {
        put: {
          tags: ['Admin Pesanan & Laporan'],
          summary: 'Verifikasi manual pembayaran QRIS statis oleh admin (TERBAYAR / GAGAL)',
          security: authAdmin,
          parameters: [
            { name: 'id_pesanan', in: 'path', required: true, schema: { type: 'string' }, example: 'RF-20261225-DEMO01' },
          ],
          requestBody: jsonBody({
            type: 'object',
            required: ['status_bayar'],
            properties: {
              status_bayar: { type: 'string', enum: ['TERBAYAR', 'GAGAL'] },
              catatan: { type: 'string', nullable: true, maxLength: 255 },
            },
          }),
          responses: { 200: { description: 'Status pembayaran diperbarui & notif WA terkirim' }, 409: { description: 'Sudah terverifikasi / bukan BELUM_DIBAYAR' }, 422: { description: 'Pesanan dibatalkan / validasi gagal' } },
        },
      },
      '/api/payments/{id_pesanan}/status': {
        get: {
          tags: ['Pembayaran'],
          summary: 'Cek status pembayaran terbaru pesanan',
          parameters: [
            { name: 'id_pesanan', in: 'path', required: true, schema: { type: 'string' }, example: 'RF-20261225-DEMO01' },
          ],
          responses: { 200: { description: 'Status pembayaran & pesanan' }, 404: { description: 'Tidak ditemukan' } },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Pembayaran'],
          summary: 'Webhook notifikasi resmi Midtrans (verifikasi signature SHA-512)',
          requestBody: jsonBody({
            type: 'object',
            required: ['order_id', 'status_code', 'gross_amount', 'transaction_status', 'signature_key'],
            properties: {
              order_id: { type: 'string' },
              status_code: { type: 'string' },
              gross_amount: { type: 'string' },
              transaction_status: { type: 'string', example: 'settlement' },
              transaction_id: { type: 'string' },
              signature_key: { type: 'string' },
            },
          }),
          responses: { 200: { description: 'Notifikasi diproses' }, 401: { description: 'Signature tidak valid' } },
        },
      },

      // ===== Admin Pesanan & Laporan =====
      '/api/admin/orders': {
        get: {
          tags: ['Admin Pesanan & Laporan'],
          summary: 'Daftar seluruh pesanan untuk admin (dengan filter)',
          security: authAdmin,
          parameters: [
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['BARU', 'DIPROSES', 'DIKIRIM_SIAP_DIAMBIL', 'SELESAI', 'DIBATALKAN'] } },
            { name: 'status_bayar', in: 'query', schema: { type: 'string', enum: ['BELUM_DIBAYAR', 'TERBAYAR', 'GAGAL', 'DIKEMBALIKAN'] } },
            { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Cari berdasarkan ID pesanan atau nama penerima' },
          ],
          responses: okResp('Daftar pesanan'),
        },
      },
      '/api/admin/orders/{id}': {
        get: {
          tags: ['Admin Pesanan & Laporan'],
          summary: 'Detail satu pesanan untuk admin',
          security: authAdmin,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' }, example: 'RF-20261225-DEMO01' },
          ],
          responses: { 200: { description: 'Detail pesanan' }, 404: { description: 'Tidak ditemukan' } },
        },
      },
      '/api/admin/orders/{id}/status': {
        put: {
          tags: ['Admin Pesanan & Laporan'],
          summary: 'Ubah status pesanan 1 tahap (atau batalkan) + kirim notif WA pelanggan',
          security: authAdmin,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' }, example: 'RF-20261225-DEMO01' },
          ],
          requestBody: jsonBody({
            type: 'object',
            required: ['status_baru'],
            properties: {
              status_baru: { type: 'string', enum: ['DIPROSES', 'DIKIRIM_SIAP_DIAMBIL', 'SELESAI', 'DIBATALKAN'] },
              catatan: { type: 'string', nullable: true, maxLength: 255, example: 'Sedang disiapkan di kolam' },
            },
          }),
          responses: { 200: { description: 'Status diperbarui' }, 404: { description: 'Tidak ditemukan' }, 422: { description: 'Belum dibayar / urutan status tidak valid' } },
        },
      },
      '/api/admin/reports': {
        get: {
          tags: ['Admin Pesanan & Laporan'],
          summary: 'Laporan penjualan harian (14 hari) atau bulanan (6 bulan) khusus pesanan TERBAYAR',
          security: authAdmin,
          parameters: [
            { name: 'periode', in: 'query', schema: { type: 'string', enum: ['harian', 'bulanan'], default: 'harian' } },
          ],
          responses: okResp('Ringkasan omzet, deret waktu & produk terlaris'),
        },
      },

      // ===== Chatbot, FAQ & Alert =====
      '/api/faq': {
        get: {
          tags: ['Chatbot & FAQ'],
          summary: 'Daftar FAQ aktif publik',
          responses: okResp('Daftar FAQ aktif'),
        },
      },
      '/api/chatbot/message': {
        post: {
          tags: ['Chatbot & FAQ'],
          summary: 'Kirim pesan ke chatbot website (rate limited 20 pesan/menit per IP)',
          requestBody: jsonBody({
            type: 'object',
            required: ['isi'],
            properties: {
              isi: { type: 'string', example: 'berapa minimal order kemitraan?' },
              kanal: { type: 'string', enum: ['WEBSITE', 'WHATSAPP'], default: 'WEBSITE' },
              id_percakapan: { type: 'integer', nullable: true },
              session_id: { type: 'string' },
            },
          }),
          responses: { 200: { description: 'Jawaban FAQ atau status tidak terjawab' }, 429: { description: 'Rate limited' } },
        },
      },
      '/api/chatbot/escalate': {
        post: {
          tags: ['Chatbot & FAQ'],
          summary: 'Eskalasi chatbot ke admin + bot WA langsung sapa pelanggan & alert admin',
          description: 'Rate limited 5 permintaan / 15 menit per IP.',
          requestBody: jsonBody({
            type: 'object',
            required: ['nama', 'kontak', 'ringkasan'],
            properties: {
              nama: { type: 'string', example: 'Yuki' },
              kontak: { type: 'string', example: '081234567890' },
              ringkasan: { type: 'string', example: 'Minta dihubungi admin terkait grosir' },
              alasan: { type: 'string', enum: ['MINTA_DIHUBUNGI', 'TIDAK_TERJAWAB'], default: 'TIDAK_TERJAWAB' },
              kanal: { type: 'string', enum: ['WEBSITE', 'WHATSAPP'], default: 'WEBSITE' },
              id_percakapan: { type: 'integer', nullable: true },
            },
          }),
          responses: { 201: { description: 'Alert tersimpan & notifikasi WA diproses' }, 422: { description: 'Nomor WA / input tidak valid' }, 429: { description: 'Rate limited' } },
        },
      },
      '/api/chatbot/whatsapp/webhook': {
        get: {
          tags: ['Chatbot & FAQ'],
          summary: 'Verifikasi webhook Meta WhatsApp Cloud API',
          parameters: [
            { name: 'hub.mode', in: 'query', schema: { type: 'string' } },
            { name: 'hub.verify_token', in: 'query', schema: { type: 'string' } },
            { name: 'hub.challenge', in: 'query', schema: { type: 'string' } },
          ],
          responses: { 200: { description: 'Challenge terverifikasi' }, 403: { description: 'Token tidak cocok' } },
        },
        post: {
          tags: ['Chatbot & FAQ'],
          summary: 'Webhook pesan masuk WhatsApp (Evolution API v2 / Meta / generic)',
          parameters: [
            { name: 'secret', in: 'query', schema: { type: 'string' }, description: 'Secret webhook (atau lewat header x-webhook-secret / apikey)' },
          ],
          requestBody: jsonBody({
            type: 'object',
            description: 'Payload MESSAGES_UPSERT Evolution API v2 atau { from, name, text }',
            example: {
              event: 'messages.upsert',
              data: {
                key: { remoteJid: '628123456789@s.whatsapp.net', fromMe: false },
                pushName: 'Budi',
                message: { conversation: 'RF-20261225-DEMO01' },
              },
            },
          }),
          responses: { 200: { description: 'Diproses / diabaikan sesuai aturan sesi bot' }, 401: { description: 'Webhook secret tidak valid' } },
        },
      },
      '/api/admin/faq': {
        get: {
          tags: ['Admin FAQ & Alert'],
          summary: 'Daftar seluruh FAQ (aktif & nonaktif)',
          security: authAdmin,
          responses: okResp('Daftar FAQ'),
        },
        post: {
          tags: ['Admin FAQ & Alert'],
          summary: 'Tambah FAQ baru',
          security: authAdmin,
          requestBody: jsonBody({
            type: 'object',
            required: ['pertanyaan', 'jawaban'],
            properties: {
              pertanyaan: { type: 'string', maxLength: 255, example: 'Berapa minimal order grosir?' },
              kata_kunci: { type: 'string', maxLength: 255, example: 'grosir, minimal, moq' },
              jawaban: { type: 'string', example: 'Minimal order grosir mulai 20 kg.' },
              aktif: { type: 'boolean', default: true },
            },
          }),
          responses: { 201: { description: 'FAQ ditambahkan' }, 422: { description: 'Validasi gagal' } },
        },
      },
      '/api/admin/faq/{id}': {
        put: {
          tags: ['Admin FAQ & Alert'],
          summary: 'Ubah FAQ',
          security: authAdmin,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, example: 1 },
          ],
          requestBody: jsonBody({
            type: 'object',
            properties: {
              pertanyaan: { type: 'string' },
              kata_kunci: { type: 'string' },
              jawaban: { type: 'string' },
              aktif: { type: 'boolean' },
            },
          }),
          responses: { 200: { description: 'FAQ diperbarui' }, 404: { description: 'FAQ tidak ditemukan' } },
        },
        delete: {
          tags: ['Admin FAQ & Alert'],
          summary: 'Hapus FAQ',
          security: authAdmin,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, example: 1 },
          ],
          responses: { 200: { description: 'FAQ dihapus' }, 404: { description: 'FAQ tidak ditemukan' } },
        },
      },
      '/api/admin/alerts': {
        get: {
          tags: ['Admin FAQ & Alert'],
          summary: 'Daftar alert calon mitra beserta riwayat pesan percakapan',
          security: authAdmin,
          responses: okResp('Daftar alert admin'),
        },
      },
      '/api/admin/alerts/{id}/follow-up': {
        put: {
          tags: ['Admin FAQ & Alert'],
          summary: 'Tandai alert sudah ditindaklanjuti admin',
          security: authAdmin,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, example: 1 },
          ],
          responses: { 200: { description: 'Alert ditandai DITINDAKLANJUTI' }, 404: { description: 'Alert tidak ditemukan' } },
        },
      },

      // ===== Admin Keamanan & Blokir IP =====
      '/api/admin/ip-blocks': {
        get: {
          tags: ['Admin Keamanan'],
          summary: 'Daftar IP terblokir, anomali terkini, dan seluruh IP yang pernah memesan',
          security: authAdmin,
          responses: okResp('Daftar IP terblokir, anomali terkini, dan IP pemesan'),
        },
        post: {
          tags: ['Admin Keamanan'],
          summary: 'Blokir alamat IP secara manual (sementara atau permanen)',
          security: authAdmin,
          requestBody: jsonBody({
            type: 'object',
            required: ['ip'],
            properties: {
              ip: { type: 'string', example: '203.0.113.10' },
              alasan: { type: 'string', maxLength: 255, example: 'Spam pesanan palsu' },
              durasi_menit: {
                type: 'integer',
                nullable: true,
                description: 'Durasi blokir dalam menit (kosong/0 untuk permanen)',
                example: 1440,
              },
            },
          }),
          responses: { 201: { description: 'IP berhasil diblokir' }, 422: { description: 'Format IP / durasi tidak valid' } },
        },
      },
      '/api/admin/ip-blocks/{ip}': {
        delete: {
          tags: ['Admin Keamanan'],
          summary: 'Buka blokir alamat IP',
          security: authAdmin,
          parameters: [
            { name: 'ip', in: 'path', required: true, schema: { type: 'string' }, example: '203.0.113.10' },
          ],
          responses: { 200: { description: 'Blokir IP berhasil dibuka' }, 404: { description: 'IP tidak ditemukan' }, 422: { description: 'Format IP tidak valid' } },
        },
      },
    },
  };
}

export const SWAGGER_UI_HTML = `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Ratna Farm API Docs (Swagger)</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body style="margin:0">
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.ui = SwaggerUIBundle({
      url: '/api/docs.json',
      dom_id: '#swagger-ui',
      persistAuthorization: true,
    });
  </script>
</body>
</html>`;
