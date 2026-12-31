import crypto from 'node:crypto';
import { Router } from 'express';
import { PUBLIC_PRODUCT_SELECT, isProductAvailable } from '../domain/stock.js';
import {
  endBotSession,
  formatAdminAlertMessage,
  formatCustomerFollowUpMessage,
  formatOrderTrackingReply,
  formatRupiah,
  isBotInitiated,
  isBotOutboundMessage,
  isBotSessionClosed,
  markBotInitiated,
  normalizeWaNumber,
  sendWhatsAppText,
} from '../domain/whatsapp.js';
import {
  createKeyRateLimiter,
  createRateLimiter,
} from '../middleware/rateLimit.js';
import {
  addError,
  isBlank,
  isPgInt4,
  normalizeInput,
  throwIfErrors,
} from '../validate.js';

const KANALS = new Set(['WEBSITE', 'WHATSAPP']);
const ALASAN_SET = new Set(['TIDAK_TERJAWAB', 'MINTA_DIHUBUNGI']);
const ID_WA_RE = /^628\d{8,12}$/;
const ORDER_CODE_RE = /#?(RF-[A-Z0-9-]{4,})/i;
const GREETINGS = ['halo', 'hai', 'hi', 'hello', 'menu', 'mulai', 'selamat', 'p', 'assalamualaikum'];
const CLOSINGS = ['terima kasih', 'makasih', 'thanks', 'thank you', 'oke', 'ok', 'sip', 'siap', 'selesai'];

const WA_RATE_WINDOW_MS = 60 * 1000;
const WA_RATE_MAX_MSGS = 10;
const WA_MAX_UNMATCHED_STREAK = 3;

const WA_MENU_TEXT = [
  'Halo! 👋 Selamat datang di *Ratna Farm*.',
  'Balas dengan angka menu, ketik *faq*, kirim kode pesanan (`RF-...`), atau tulis pertanyaan Anda:',
  '',
  '1. Produk & Harga 🐟',
  '2. Cara Pesan & Pembayaran 🧾',
  '3. Pengiriman & Jadwal Panen 🚚',
  '4. Lacak Pesanan 📦',
  '5. Kemitraan & Grosir 🤝',
  '6. Tentang Sistem Bioflok 🌊',
  '7. Minta Dihubungi Admin 💬',
  '',
  '_Ketik *selesai* kapan saja untuk mengakhiri sesi bot._',
].join('\n');

function timingSafeEqualSecret(a, b) {
  const left = crypto.createHash('sha256').update(String(a || '')).digest();
  const right = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(left, right);
}

function wordMatch(text, keyword) {
  if (!keyword) return false;
  if (keyword.length <= 3) {
    return text.split(/[^a-z0-9]+/).includes(keyword);
  }
  return text.includes(keyword);
}

function matchFaqEntry(faqs, rawText) {
  const text = String(rawText || '').toLowerCase().trim();
  if (!text) return null;

  let best = null;
  let bestScore = 0;
  for (const f of faqs) {
    if (!f.aktif) continue;
    const keywords = String(f.kata_kunci || '')
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);

    let score = 0;
    for (const kw of keywords) {
      if (wordMatch(text, kw)) {
        score += kw.length > 3 ? 2 : 1;
      }
    }
    if (score === 0 && f.pertanyaan) {
      const qLower = String(f.pertanyaan).toLowerCase();
      if (text.length >= 6 && qLower.includes(text)) score = 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = f;
    }
  }
  return best;
}

function unwrapWaMessage(msg) {
  let cur = msg || {};
  for (let i = 0; i < 4; i += 1) {
    if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message;
    else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message;
    else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message;
    else if (cur.editedMessage?.message) cur = cur.editedMessage.message;
    else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message;
    else break;
  }
  return cur;
}

// Mengekstrak pesan masuk dari payload Evolution API v2, Meta Cloud API, atau format sederhana
function parseIncomingWhatsApp(body) {
  if (!body || typeof body !== 'object') return { ignored: true };

  // Format Evolution API v2 (event: messages.upsert / MESSAGES_UPSERT)
  if (body.event || (body.data && body.data.key)) {
    const ev = String(body.event || '').toLowerCase().replace(/_/g, '.');
    if (ev && ev !== 'messages.upsert') return { ignored: true, reason: `event:${ev}` };

    const msgData = Array.isArray(body.data) ? body.data[0] : body.data;
    const key = msgData?.key;
    if (!key) return { ignored: true, reason: 'missing_key' };

    const rawJid = String(key.remoteJid || '');
    if (!rawJid || rawJid.endsWith('@g.us') || rawJid === 'status@broadcast') {
      return { ignored: true, reason: 'group_or_status' };
    }

    const altJid = String(
      key.remoteJidAlt || key.senderPn || key.participantAlt || msgData.participant || ''
    );
    const phoneJid =
      rawJid.endsWith('@lid') && altJid && !altJid.endsWith('@lid') ? altJid : rawJid;

    const m = unwrapWaMessage(msgData.message);
    const text = normalizeInput(
      m.conversation ??
        m.extendedTextMessage?.text ??
        m.imageMessage?.caption ??
        m.videoMessage?.caption ??
        m.documentMessage?.caption ??
        m.buttonsResponseMessage?.selectedDisplayText ??
        m.listResponseMessage?.title ??
        m.templateButtonReplyMessage?.selectedDisplayText
    );
    const digits = normalizeWaNumber(phoneJid);

    if (key.fromMe) {
      return {
        ignored: true,
        reason: 'from_me',
        fromMe: true,
        messageId: key.id || '',
        fromDigits: digits,
        text: text || '',
      };
    }

    if (!digits || !text) {
      return {
        ignored: true,
        reason: 'empty_text',
        rawJid,
        altJid,
        msgKeys: Object.keys(msgData.message || {}),
      };
    }

    const isLidOnly = phoneJid.endsWith('@lid');
    return {
      ignored: false,
      from: isLidOnly ? phoneJid : `+${digits}`,
      replyTo: isLidOnly ? phoneJid : `+${digits}`,
      rawJid,
      altJid,
      name: normalizeInput(msgData.pushName) || `WhatsApp ${isLidOnly ? phoneJid : `+${digits}`}`,
      text,
    };
  }

  // Format Meta WhatsApp Cloud API atau generic JSON { from, name, text }
  const waEntry = body?.entry?.[0]?.changes?.[0]?.value;
  const incomingMsg = waEntry?.messages?.[0];
  const rawFrom = normalizeInput(incomingMsg?.from ?? body.from ?? body.sender);
  const text = normalizeInput(incomingMsg?.text?.body ?? body.text ?? body.message);
  if (!rawFrom || !text) return { ignored: true, reason: 'empty_payload' };

  const digits = normalizeWaNumber(rawFrom);
  const from = digits ? `+${digits}` : rawFrom;
  const name =
    normalizeInput(waEntry?.contacts?.[0]?.profile?.name ?? body.name) ||
    `WhatsApp ${from}`;

  return { ignored: false, from, replyTo: from, name, text };
}

async function lookupOrderForTracking(db, orderId) {
  const orderRes = await db.query(
    'SELECT * FROM pesanan WHERE id_pesanan = $1 LIMIT 1',
    [orderId]
  );
  const order = orderRes.rows[0];
  if (!order) return null;

  const [itemsRes, payRes] = await Promise.all([
    db.query(
      `SELECT dp.jumlah_kg, dp.subtotal, p.nama
       FROM detail_pesanan dp
       JOIN produk p ON p.id_produk = dp.id_produk
       WHERE dp.id_pesanan = $1
       ORDER BY dp.id_detail ASC`,
      [order.id_pesanan]
    ),
    db.query(
      `SELECT status_bayar FROM pembayaran
       WHERE id_pesanan = $1
       ORDER BY id_pembayaran DESC
       LIMIT 1`,
      [order.id_pesanan]
    ),
  ]);

  return {
    ...order,
    status_bayar: payRes.rows[0]?.status_bayar ?? 'BELUM_DIBAYAR',
    items: itemsRes.rows,
  };
}

async function buildMenuReply(db, menuNo) {
  switch (menuNo) {
    case 1: {
      const { rows } = await db.query(
        `${PUBLIC_PRODUCT_SELECT}
         WHERE p.status = 'AKTIF'
         ORDER BY p.dibuat_pada DESC`
      );
      if (rows.length === 0) {
        return 'Katalog produk sedang diperbarui. Silakan hubungi admin untuk info stok terbaru.';
      }
      const list = rows
        .map((p) =>
          isProductAvailable(p)
            ? `• *${p.nama}*: ${formatRupiah(p.harga_per_kg)} / kg${p.varian === 'MARINASI' ? ' (Pre-Order)' : ''}`
            : `• *${p.nama}*: stok sedang habis`
        )
        .join('\n');
      return `🐟 *Produk & Harga Ratna Farm:*\n\n${list}\n\nBalas *menu* untuk kembali ke daftar menu.`;
    }
    case 2:
      return (
        '🧾 *Cara Pesan & Pembayaran:*\n' +
        '1. Pilih produk & paket berat di website Ratna Farm.\n' +
        '2. Isi alamat pengantaran (atau pilih Ambil Sendiri di kolam).\n' +
        '3. Bayar lewat QRIS — status otomatis terverifikasi & pesanan langsung diproses.'
      );
    case 3:
      return (
        '🚚 *Pengiriman & Jadwal Panen:*\n' +
        '• Diantar (khusus Jabodetabek): ongkir otomatis sesuai jarak & berat.\n' +
        '• Ambil sendiri di kolam Jatikramat, Bekasi: *Gratis*.\n' +
        '• Jadwal panen: Pagi 07.00–09.00 WIB & Siang 14.00–16.00 WIB.'
      );
    case 4:
      return (
        '📦 *Lacak Pesanan:*\n' +
        'Cukup balas chat ini dengan *kode pesanan Anda* (contoh: `RF-20261225-XXXXXX`) untuk melihat status terbaru langsung di WhatsApp.'
      );
    case 5:
      return (
        '🤝 *Kemitraan & Grosir Ratna Farm:*\n' +
        '• Harga khusus grosir (paket 20/30/50/100 kg & kontrak B2B).\n' +
        '• MOQ fleksibel mulai 25 kg / kirim untuk restoran, katering & agen.\n' +
        '• Balas *7* bila ingin langsung dihubungi admin kemitraan.'
      );
    case 6:
      return (
        '🌊 *Tentang Sistem Bioflok:*\n' +
        'Ikan nila Ratna Farm dibudidayakan di 10 kolam bioflok terpal bundar tanpa lumpur dengan aerasi 24 jam & probiotik alami, sehingga daging padat, manis, dan bebas bau tanah.'
      );
    default:
      return null;
  }
}

export function createChatbotRouter(
  db,
  authAdmin,
  optionalCustomer,
  options = {}
) {
  const router = Router();
  const withOptCustomer = optionalCustomer || ((_req, _res, next) => next());
  const {
    waVerifyToken = '',
    waAdminPhone = '',
    evolutionWebhookSecret = '',
    timezone = 'Asia/Jakarta',
    ipGuard = null,
  } = options;
  const messageLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 20,
    onLimit: (req) => ipGuard?.recordAnomaly(req, 'Rate limit chatbot website terlampaui'),
  });
  const escalateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    onLimit: (req) => ipGuard?.recordAnomaly(req, 'Rate limit eskalasi kemitraan terlampaui'),
  });
  const escalatePhoneLimiter = createKeyRateLimiter({
    windowMs: 24 * 60 * 60 * 1000,
    max: 2,
  });
  // shortcut: in-memory per-sender WA rate limiter & unmatched streak counter, upgrade to Redis if running >1 container
  const waSenderHits = new Map();
  const unmatchedStreaks = new Map();

  function checkWaSenderRateLimit(senderDigits) {
    const now = Date.now();
    if (waSenderHits.size > 1000) {
      for (const [k, v] of waSenderHits.entries()) {
        if (v.resetAt <= now) waSenderHits.delete(k);
      }
    }
    const entry = waSenderHits.get(senderDigits);
    if (!entry || entry.resetAt <= now) {
      waSenderHits.set(senderDigits, { count: 1, resetAt: now + WA_RATE_WINDOW_MS, warned: false });
      return 'ok';
    }
    entry.count += 1;
    if (entry.count <= WA_RATE_MAX_MSGS) return 'ok';
    if (!entry.warned) {
      entry.warned = true;
      return 'warn';
    }
    return 'drop';
  }

  function phoneDigitCandidates(senderDigits) {
    if (!senderDigits) return [];
    return senderDigits.startsWith('62')
      ? [senderDigits, `0${senderDigits.slice(2)}`, senderDigits.slice(2)]
      : [senderDigits];
  }

  async function isPhoneRegisteredInDb(senderDigits) {
    const candidates = phoneDigitCandidates(senderDigits);
    if (candidates.length === 0) return false;
    const { rows } = await db.query(
      `SELECT 1 FROM pesanan
       WHERE REGEXP_REPLACE(no_kontak, '[^0-9]', '', 'g') = ANY($1::text[])
       LIMIT 1`,
      [candidates]
    );
    return rows.length > 0;
  }

  async function hasRecentWebsiteEscalation(senderDigits) {
    const candidates = phoneDigitCandidates(senderDigits);
    if (candidates.length === 0) return false;
    const { rows } = await db.query(
      `SELECT 1 FROM percakapan
       WHERE kanal = 'WEBSITE'
         AND status = 'DITERUSKAN'
         AND waktu_mulai >= NOW() - INTERVAL '24 hours'
         AND REGEXP_REPLACE(kontak, '[^0-9]', '', 'g') = ANY($1::text[])
       LIMIT 1`,
      [candidates]
    );
    return rows.length > 0;
  }

  async function alertAdminViaWa(payload) {
    if (!waAdminPhone) return false;
    return sendWhatsAppText(options, waAdminPhone, formatAdminAlertMessage(payload), {
      initiateSession: false,
    });
  }

  // GET /api/faq (daftar FAQ aktif publik untuk chatbot)
  router.get('/faq', async (_req, res) => {
    const { rows } = await db.query(
      `SELECT id_faq, pertanyaan, kata_kunci, jawaban, aktif
       FROM basis_pengetahuan
       WHERE aktif = TRUE
       ORDER BY id_faq ASC`
    );
    return res.json({ success: true, data: rows });
  });

  // POST /api/chatbot/message (cari jawaban dari basis_pengetahuan + simpan percakapan & pesan)
  router.post('/chatbot/message', messageLimiter, withOptCustomer, async (req, res) => {
    const body = req.body || {};
    const isi = normalizeInput(body.isi);
    const kanal = KANALS.has(body.kanal) ? body.kanal : 'WEBSITE';
    const rawConvId = normalizeInput(body.id_percakapan);
    const idPengirim =
      normalizeInput(body.id_pengirim ?? body.session_id) ||
      (req.customer ? `pelanggan-${req.customer.id_pelanggan}` : crypto.randomUUID());

    const errors = {};
    if (isBlank(isi) || typeof isi !== 'string' || isi.length > 1000) {
      addError(errors, 'isi', 'Pesan wajib diisi (maks 1000 karakter).');
    }
    throwIfErrors(errors);

    const faqRes = await db.query(
      `SELECT id_faq, pertanyaan, kata_kunci, jawaban, aktif
       FROM basis_pengetahuan
       WHERE aktif = TRUE
       ORDER BY id_faq ASC`
    );
    const matched = matchFaqEntry(faqRes.rows, isi);

    const idPengirimClean = String(idPengirim).slice(0, 100);
    const customerId = req.customer?.id_pelanggan ?? null;

    const convId = await db.withTransaction(async (client) => {
      let currentId = rawConvId && isPgInt4(rawConvId) ? Number(rawConvId) : null;
      if (currentId) {
        const check = await client.query(
          `SELECT id_percakapan FROM percakapan
           WHERE id_percakapan = $1
             AND kanal = 'WEBSITE'
             AND (id_pengirim = $2 OR ($3::int IS NOT NULL AND id_pelanggan = $3))
           LIMIT 1`,
          [currentId, idPengirimClean, customerId]
        );
        if (!check.rows[0]) currentId = null;
      }

      if (!currentId) {
        const ins = await client.query(
          `INSERT INTO percakapan
             (id_pelanggan, kanal, id_pengirim, nama_calon_mitra, kontak, waktu_mulai, status)
           VALUES ($1, $2, $3, $4, $5, NOW(), 'AKTIF')
           RETURNING id_percakapan`,
          [
            customerId,
            kanal,
            idPengirimClean,
            req.customer?.nama ?? 'Pengunjung Website',
            req.customer?.no_whatsapp ?? '-',
          ]
        );
        currentId = ins.rows[0].id_percakapan;
      }

      await client.query(
        `INSERT INTO pesan_chat (id_percakapan, isi, pengirim, terjawab, waktu_kirim)
         VALUES ($1, $2, 'CALON_MITRA', $3, NOW())`,
        [currentId, isi, Boolean(matched)]
      );

      if (matched) {
        await client.query(
          `INSERT INTO pesan_chat (id_percakapan, isi, pengirim, terjawab, waktu_kirim)
           VALUES ($1, $2, 'CHATBOT', TRUE, NOW())`,
          [currentId, matched.jawaban]
        );
      }

      return currentId;
    });

    if (matched) {
      return res.json({
        success: true,
        data: {
          id_percakapan: convId,
          terjawab: true,
          id_faq: matched.id_faq,
          topik: matched.pertanyaan,
          jawaban: matched.jawaban,
        },
      });
    }

    return res.json({
      success: true,
      data: {
        id_percakapan: convId,
        terjawab: false,
        alasan: 'TIDAK_TERJAWAB',
        jawaban: null,
      },
    });
  });

  // POST /api/chatbot/escalate (simpan alert_admin + bot WA sapa pelanggan & alert admin)
  router.post('/chatbot/escalate', escalateLimiter, withOptCustomer, async (req, res) => {
    const body = req.body || {};
    const kanal = KANALS.has(body.kanal) ? body.kanal : 'WEBSITE';
    const nama = normalizeInput(body.nama) || req.customer?.nama;
    const kontak = normalizeInput(body.kontak ?? body.whatsapp) || req.customer?.no_whatsapp;
    const ringkasan = normalizeInput(body.ringkasan ?? body.pertanyaan);
    const rawAlasan = String(body.alasan || '').trim().toUpperCase();
    const alasan = ALASAN_SET.has(rawAlasan)
      ? rawAlasan
      : rawAlasan === 'MINTA'
        ? 'MINTA_DIHUBUNGI'
        : 'TIDAK_TERJAWAB';
    const rawConvId = normalizeInput(body.id_percakapan);
    const idPengirim =
      normalizeInput(body.id_pengirim ?? body.session_id) ||
      (req.customer ? `pelanggan-${req.customer.id_pelanggan}` : crypto.randomUUID());

    const normalizedWa = normalizeWaNumber(kontak);
    const errors = {};
    if (isBlank(nama) || typeof nama !== 'string' || nama.length > 100) {
      addError(errors, 'nama', 'Nama calon mitra wajib diisi (maks 100 karakter).');
    }
    if (
      isBlank(kontak) ||
      typeof kontak !== 'string' ||
      kontak.length > 50 ||
      !ID_WA_RE.test(normalizedWa)
    ) {
      addError(errors, 'kontak', 'Nomor WhatsApp Indonesia tidak valid (contoh: 081234567890).');
    }
    if (isBlank(ringkasan) || typeof ringkasan !== 'string' || ringkasan.length > 1000) {
      addError(errors, 'ringkasan', 'Ringkasan pertanyaan wajib diisi (maks 1000 karakter).');
    }
    throwIfErrors(errors);

    const phoneLimit = escalatePhoneLimiter.check(normalizedWa);
    if (!phoneLimit.allowed) {
      await ipGuard?.recordAnomaly(req, 'Batas harian eskalasi per nomor WA terlampaui');
      res.setHeader('Retry-After', String(phoneLimit.retryAfter));
      return res.status(429).json({
        success: false,
        message:
          'Nomor WhatsApp ini sudah mencapai batas pengajuan hari ini. Admin akan segera menghubungi Anda atau coba lagi besok.',
        retry_after_seconds: phoneLimit.retryAfter,
      });
    }

    const idPengirimClean = String(idPengirim).slice(0, 100);
    const customerId = req.customer?.id_pelanggan ?? null;

    const saved = await db.withTransaction(async (client) => {
      let convId = rawConvId && isPgInt4(rawConvId) ? Number(rawConvId) : null;
      if (convId) {
        const upd = await client.query(
          `UPDATE percakapan
           SET nama_calon_mitra = $1, kontak = $2, status = 'DITERUSKAN',
               id_pelanggan = COALESCE(id_pelanggan, $3), diperbarui_pada = NOW()
           WHERE id_percakapan = $4
             AND kanal = 'WEBSITE'
             AND (id_pengirim = $5 OR ($3::int IS NOT NULL AND id_pelanggan = $3))
           RETURNING id_percakapan`,
          [nama, kontak, customerId, convId, idPengirimClean]
        );
        if (!upd.rows[0]) convId = null;
      }

      if (!convId) {
        const ins = await client.query(
          `INSERT INTO percakapan
             (id_pelanggan, kanal, id_pengirim, nama_calon_mitra, kontak, waktu_mulai, status)
           VALUES ($1, $2, $3, $4, $5, NOW(), 'DITERUSKAN')
           RETURNING id_percakapan`,
          [customerId, kanal, idPengirimClean, nama, kontak]
        );
        convId = ins.rows[0].id_percakapan;
        await client.query(
          `INSERT INTO pesan_chat (id_percakapan, isi, pengirim, terjawab, waktu_kirim)
           VALUES ($1, $2, 'CALON_MITRA', FALSE, NOW())`,
          [convId, ringkasan]
        );
      }

      const alertRes = await client.query(
        `INSERT INTO alert_admin
           (id_percakapan, alasan, ringkasan, kontak_calon_mitra, waktu_kirim, status, id_admin_penindak)
         VALUES ($1, $2, $3, $4, NOW(), 'TERKIRIM', NULL)
         RETURNING *`,
        [convId, alasan, ringkasan, kontak]
      );
      return alertRes.rows[0];
    });

    escalatePhoneLimiter.record(normalizedWa);

    const adminDigits = normalizeWaNumber(waAdminPhone);
    const shouldPingCustomer = kanal === 'WEBSITE';
    const shouldPingAdmin = Boolean(adminDigits) && (!shouldPingCustomer || adminDigits !== normalizedWa);

    const [customerWaSent, waSent] = await Promise.all([
      shouldPingCustomer
        ? sendWhatsAppText(
            options,
            normalizedWa,
            formatCustomerFollowUpMessage({ nama, ringkasan, alasan })
          )
        : false,
      shouldPingAdmin
        ? alertAdminViaWa({ nama, kontak, ringkasan, alasan, kanal })
        : false,
    ]);

    return res.status(201).json({
      success: true,
      message: 'Pertanyaan Anda sudah diteruskan ke admin.',
      data: {
        ...saved,
        nama_calon_mitra: nama,
        kanal,
        wa_notified: waSent,
        customer_wa_notified: customerWaSent,
      },
    });
  });

  // GET /api/chatbot/whatsapp/webhook (verifikasi Meta WhatsApp Cloud API)
  router.get('/chatbot/whatsapp/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    if (waVerifyToken && mode === 'subscribe' && token === waVerifyToken) {
      return res.status(200).send(String(challenge || ''));
    }
    return res.sendStatus(403);
  });

  // POST /api/chatbot/whatsapp/webhook (Evolution API v2 + Webhook By Events + Meta + generic)
  router.post(['/chatbot/whatsapp/webhook', '/chatbot/whatsapp/webhook/:eventName'], async (req, res) => {
    const logWa = !options.waSender;
    if (!evolutionWebhookSecret) {
      if (!options.waSender) {
        if (logWa) console.warn('[WA webhook] 503 EVOLUTION_WEBHOOK_SECRET belum dikonfigurasi');
        return res.status(503).json({
          success: false,
          message: 'EVOLUTION_WEBHOOK_SECRET belum dikonfigurasi.',
        });
      }
    } else {
      const provided =
        req.header('x-webhook-secret') ||
        String(req.query.secret || '') ||
        req.header('apikey') ||
        '';
      if (!provided || !timingSafeEqualSecret(provided, evolutionWebhookSecret)) {
        if (logWa) console.warn('[WA webhook] 401 secret tidak cocok');
        return res.status(401).json({ success: false, message: 'Webhook secret tidak valid.' });
      }
    }

    const incoming = parseIncomingWhatsApp(req.body);
    if (incoming.ignored) {
      // Human takeover: jika admin balas manual (fromMe yang bukan echo pesan bot), langsung tutup sesi bot
      if (
        incoming.fromMe &&
        incoming.fromDigits &&
        incoming.text &&
        !isBotOutboundMessage({ messageId: incoming.messageId, text: incoming.text })
      ) {
        if (isBotInitiated(incoming.fromDigits) || !isBotSessionClosed(incoming.fromDigits)) {
          endBotSession(incoming.fromDigits);
          unmatchedStreaks.delete(incoming.fromDigits);
          if (logWa) {
            console.log('[WA webhook] admin balas manual -> sesi bot ditutup:', incoming.fromDigits);
          }
        }
      } else if (logWa && incoming.reason === 'empty_text') {
        console.log('[WA webhook] diabaikan (empty_text):', {
          rawJid: incoming.rawJid,
          altJid: incoming.altJid,
          msgKeys: incoming.msgKeys,
        });
      }
      return res.json({ success: true, ignored: true });
    }

    const { from, replyTo, rawJid, altJid, name, text } = incoming;
    const senderDigits = normalizeWaNumber(from);
    const orderMatch = text.match(ORDER_CODE_RE);

    if (logWa) {
      console.log('[WA webhook] masuk:', {
        from,
        rawJid: rawJid || undefined,
        altJid: altJid || undefined,
        name,
        text: text.slice(0, 80),
      });
    }

    // Chat umum hanya merespons nomor yang dihubungi bot duluan (24 jam).
    // Cek kode pesanan RF-... hanya direspons jika nomor WA pengirim terdaftar di database.
    let activeSession = isBotInitiated(senderDigits);
    if (!activeSession && !orderMatch && !isBotSessionClosed(senderDigits)) {
      if (await hasRecentWebsiteEscalation(senderDigits)) {
        markBotInitiated(senderDigits);
        activeSession = true;
      }
    }

    const isLidOnly = from.endsWith('@lid');
    const adminDigits = normalizeWaNumber(waAdminPhone);
    const isAdminSender = Boolean(adminDigits && senderDigits === adminDigits);
    const phoneRegistered = orderMatch
      ? !isLidOnly && (isAdminSender || (await isPhoneRegisteredInDb(senderDigits)))
      : false;

    if (!activeSession) {
      if (!orderMatch) {
        if (logWa) console.log('[WA webhook] diabaikan (bot_not_initiated):', from);
        return res.json({ success: true, ignored: true, reason: 'bot_not_initiated' });
      }
      if (!phoneRegistered) {
        if (logWa) console.log('[WA webhook] diabaikan (phone_not_registered):', from);
        return res.json({ success: true, ignored: true, reason: 'phone_not_registered' });
      }
    }

    // Rate limit per nomor WA pengirim agar tidak bisa spam bot
    const limitState = checkWaSenderRateLimit(senderDigits);
    if (limitState === 'drop') {
      return res.json({ success: true, ignored: true, reason: 'rate_limited' });
    }
    if (limitState === 'warn') {
      await sendWhatsAppText(
        options,
        replyTo,
        'Terlalu banyak pesan dalam waktu singkat. Mohon tunggu 1 menit sebelum mengirim pesan lagi ya 🙏',
        { initiateSession: false }
      );
      return res.json({ success: true, ignored: true, reason: 'rate_limited' });
    }

    const lower = text.toLowerCase().trim();

    let reply = null;
    let terjawab = true;
    let alasanAlert = null;
    let closingSession = false;

    // 1. Cek kode pesanan (hanya pemilik nomor WA pada pesanan atau admin)
    if (orderMatch) {
      if (!phoneRegistered) {
        reply =
          'Maaf, fitur cek status pesanan hanya dapat digunakan oleh nomor WhatsApp yang sudah terdaftar di sistem Ratna Farm. Ketik *menu* untuk bantuan lainnya.';
      } else {
        const orderId = orderMatch[1].toUpperCase();
        const order = await lookupOrderForTracking(db, orderId);
        const isOrderOwner =
          order &&
          (normalizeWaNumber(order.no_kontak) === senderDigits || isAdminSender);
        reply = isOrderOwner
          ? formatOrderTrackingReply(order, timezone)
          : `Maaf, kode pesanan *#${orderId}* tidak ditemukan di sistem kami. Mohon periksa kembali kode pesanan Anda (contoh: \`RF-20261225-XXXXXX\`)${activeSession ? ' atau ketik *menu* untuk bantuan.' : '.'}`;
      }
    }

    // 2. Cek perintah daftar FAQ
    if (!reply && (lower === 'faq' || lower === 'daftar faq')) {
      const faqListRes = await db.query(
        `SELECT id_faq, pertanyaan, kata_kunci, jawaban, aktif
         FROM basis_pengetahuan
         WHERE aktif = TRUE
         ORDER BY id_faq ASC`
      );
      if (faqListRes.rows.length > 0) {
        const items = faqListRes.rows
          .slice(0, 15)
          .map((f, idx) => `${idx + 1}. ${f.pertanyaan}`)
          .join('\n');
        reply = `❓ *Daftar FAQ Ratna Farm:*\n\n${items}\n\nKetik langsung pertanyaan Anda (atau balas *menu*) untuk mendapatkan jawabannya.`;
      } else {
        reply = WA_MENU_TEXT;
      }
    }

    // 3. Cek salam / kata menu
    if (!reply && GREETINGS.some((g) => wordMatch(lower, g))) {
      reply = WA_MENU_TEXT;
    }

    // 4. Cek pilihan menu bernomor 1-7
    const numMatch = !reply ? lower.match(/^([1-7])[.)]?$/) : null;
    if (numMatch) {
      const num = Number(numMatch[1]);
      if (num === 7) {
        terjawab = false;
        alasanAlert = 'MINTA_DIHUBUNGI';
        reply =
          'Baik, permintaan Anda sudah diteruskan ke admin Ratna Farm. Admin kami akan segera menghubungi Anda di nomor WhatsApp ini. 🙏';
      } else {
        reply = await buildMenuReply(db, num);
      }
    }

    // 5. Cek ucapan penutup (sekaligus mengakhiri sesi bot agar chat pribadi berikutnya tidak dibalas bot)
    if (!reply && CLOSINGS.some((c) => wordMatch(lower, c))) {
      closingSession = true;
      reply = 'Terima kasih sudah menghubungi Ratna Farm 🙏 Sesi asisten otomatis telah ditutup.';
    }

    // 6. Cek basis pengetahuan FAQ aktif dari PostgreSQL
    if (!reply) {
      const faqRes = await db.query(
        `SELECT id_faq, pertanyaan, kata_kunci, jawaban, aktif
         FROM basis_pengetahuan
         WHERE aktif = TRUE
         ORDER BY id_faq ASC`
      );
      const matched = matchFaqEntry(faqRes.rows, text);
      if (matched) {
        reply = matched.jawaban;
      } else {
        const streak = (unmatchedStreaks.get(senderDigits) || 0) + 1;
        if (streak >= WA_MAX_UNMATCHED_STREAK) {
          unmatchedStreaks.delete(senderDigits);
          endBotSession(senderDigits);
          if (logWa) {
            console.log('[WA webhook] 3x pesan di luar bot -> sesi bot ditutup:', from);
          }
          return res.json({ success: true, ignored: true, reason: 'auto_stopped_unmatched' });
        }
        unmatchedStreaks.set(senderDigits, streak);
        terjawab = false;
        alasanAlert = 'TIDAK_TERJAWAB';
        reply =
          'Maaf, pertanyaan Anda belum ada di daftar otomatis kami. Pertanyaan sudah diteruskan ke admin Ratna Farm dan akan segera dibalas.\n\n(Ketik *menu* atau *faq* untuk informasi otomatis, atau *selesai* untuk menutup sesi.)';
      }
    }

    if (terjawab) {
      unmatchedStreaks.delete(senderDigits);
    }

    await db.withTransaction(async (client) => {
      const convRes = await client.query(
        `INSERT INTO percakapan
           (id_pelanggan, kanal, id_pengirim, nama_calon_mitra, kontak, waktu_mulai, status)
         VALUES (NULL, 'WHATSAPP', $1, $2, $3, NOW(), $4)
         RETURNING id_percakapan`,
        [from.slice(0, 100), name.slice(0, 100), from.slice(0, 50), terjawab ? 'AKTIF' : 'DITERUSKAN']
      );
      const convId = convRes.rows[0].id_percakapan;

      await client.query(
        `INSERT INTO pesan_chat (id_percakapan, isi, pengirim, terjawab, waktu_kirim)
         VALUES ($1, $2, 'CALON_MITRA', $3, NOW())`,
        [convId, text, terjawab]
      );
      await client.query(
        `INSERT INTO pesan_chat (id_percakapan, isi, pengirim, terjawab, waktu_kirim)
         VALUES ($1, $2, 'CHATBOT', TRUE, NOW())`,
        [convId, reply]
      );

      if (!terjawab && alasanAlert) {
        await client.query(
          `INSERT INTO alert_admin
             (id_percakapan, alasan, ringkasan, kontak_calon_mitra, waktu_kirim, status, id_admin_penindak)
           VALUES ($1, $2, $3, $4, NOW(), 'TERKIRIM', NULL)`,
          [convId, alasanAlert, text, from.slice(0, 50)]
        );
      }
    });

    if (closingSession) {
      unmatchedStreaks.delete(senderDigits);
      endBotSession(senderDigits);
    }

    // Balas otomatis ke pengirim + kirim alert WA ke admin bila eskalasi
    const replied = await sendWhatsAppText(options, replyTo, reply, { initiateSession: false });
    if (logWa) {
      console.log('[WA webhook] balas:', { to: replyTo, replied });
    }
    if (!terjawab && alasanAlert) {
      await alertAdminViaWa({
        nama: name,
        kontak: from,
        ringkasan: text,
        alasan: alasanAlert,
        kanal: 'WHATSAPP',
      });
    }

    return res.json({
      success: true,
      data: { terjawab, replied, reply },
    });
  });

  // ===== ADMIN FAQ =====
  router.get('/admin/faq', authAdmin, async (_req, res) => {
    const { rows } = await db.query(
      'SELECT * FROM basis_pengetahuan ORDER BY id_faq ASC'
    );
    return res.json({ success: true, data: rows });
  });

  router.post('/admin/faq', authAdmin, async (req, res) => {
    const body = req.body || {};
    const pertanyaan = normalizeInput(body.pertanyaan);
    const kataKunci = normalizeInput(body.kata_kunci) ?? '';
    const jawaban = normalizeInput(body.jawaban);
    const aktif = body.aktif !== false;

    const errors = {};
    if (isBlank(pertanyaan) || typeof pertanyaan !== 'string' || pertanyaan.length > 255) {
      addError(errors, 'pertanyaan', 'Pertanyaan wajib diisi (maks 255 karakter).');
    }
    if (typeof kataKunci !== 'string' || kataKunci.length > 255) {
      addError(errors, 'kata_kunci', 'Kata kunci maksimal 255 karakter.');
    }
    if (isBlank(jawaban) || typeof jawaban !== 'string') {
      addError(errors, 'jawaban', 'Jawaban wajib diisi.');
    }
    throwIfErrors(errors);

    const inserted = await db.query(
      `INSERT INTO basis_pengetahuan (pertanyaan, kata_kunci, jawaban, aktif)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [pertanyaan, kataKunci, jawaban, Boolean(aktif)]
    );
    return res.status(201).json({
      success: true,
      message: 'FAQ berhasil ditambahkan.',
      data: inserted.rows[0],
    });
  });

  router.put('/admin/faq/:id', authAdmin, async (req, res) => {
    if (!isPgInt4(req.params.id)) {
      return res.status(404).json({ message: 'FAQ tidak ditemukan.' });
    }
    const id = Number(req.params.id);
    const existing = await db.query(
      'SELECT * FROM basis_pengetahuan WHERE id_faq = $1 LIMIT 1',
      [id]
    );
    if (!existing.rows[0]) {
      return res.status(404).json({ message: 'FAQ tidak ditemukan.' });
    }

    const body = req.body || {};
    const cur = existing.rows[0];
    const pertanyaan =
      body.pertanyaan !== undefined ? normalizeInput(body.pertanyaan) : cur.pertanyaan;
    const kataKunci =
      body.kata_kunci !== undefined ? (normalizeInput(body.kata_kunci) ?? '') : cur.kata_kunci;
    const jawaban =
      body.jawaban !== undefined ? normalizeInput(body.jawaban) : cur.jawaban;
    const aktif = body.aktif !== undefined ? Boolean(body.aktif) : cur.aktif;

    const errors = {};
    if (isBlank(pertanyaan) || typeof pertanyaan !== 'string' || pertanyaan.length > 255) {
      addError(errors, 'pertanyaan', 'Pertanyaan wajib diisi (maks 255 karakter).');
    }
    if (typeof kataKunci !== 'string' || kataKunci.length > 255) {
      addError(errors, 'kata_kunci', 'Kata kunci maksimal 255 karakter.');
    }
    if (isBlank(jawaban) || typeof jawaban !== 'string') {
      addError(errors, 'jawaban', 'Jawaban wajib diisi.');
    }
    throwIfErrors(errors);

    const updated = await db.query(
      `UPDATE basis_pengetahuan
       SET pertanyaan = $1, kata_kunci = $2, jawaban = $3, aktif = $4, diperbarui_pada = NOW()
       WHERE id_faq = $5
       RETURNING *`,
      [pertanyaan, kataKunci, jawaban, aktif, id]
    );
    return res.json({
      success: true,
      message: 'FAQ berhasil diperbarui.',
      data: updated.rows[0],
    });
  });

  router.delete('/admin/faq/:id', authAdmin, async (req, res) => {
    if (!isPgInt4(req.params.id)) {
      return res.status(404).json({ message: 'FAQ tidak ditemukan.' });
    }
    const deleted = await db.query(
      'DELETE FROM basis_pengetahuan WHERE id_faq = $1 RETURNING id_faq',
      [Number(req.params.id)]
    );
    if (!deleted.rows[0]) {
      return res.status(404).json({ message: 'FAQ tidak ditemukan.' });
    }
    return res.json({ success: true, message: 'FAQ berhasil dihapus.' });
  });

  // ===== ADMIN ALERTS =====
  router.get('/admin/alerts', authAdmin, async (_req, res) => {
    const { rows } = await db.query(
      `SELECT a.id_alert, a.id_percakapan, a.alasan, a.ringkasan,
              a.kontak_calon_mitra, a.waktu_kirim, a.status, a.id_admin_penindak,
              c.nama_calon_mitra, c.kanal
       FROM alert_admin a
       JOIN percakapan c ON c.id_percakapan = a.id_percakapan
       ORDER BY a.waktu_kirim DESC`
    );

    const convIds = Array.from(new Set(rows.map((r) => Number(r.id_percakapan))));
    const msgMap = new Map();
    if (convIds.length > 0) {
      const msgRes = await db.query(
        `SELECT id_percakapan, pengirim, isi, waktu_kirim AS waktu
         FROM pesan_chat
         WHERE id_percakapan = ANY($1::int[])
         ORDER BY waktu_kirim ASC, id_pesan ASC`,
        [convIds]
      );
      for (const m of msgRes.rows) {
        const cid = Number(m.id_percakapan);
        if (!msgMap.has(cid)) msgMap.set(cid, []);
        msgMap.get(cid).push(m);
      }
    }

    return res.json({
      success: true,
      data: rows.map((r) => ({
        ...r,
        pesan: msgMap.get(Number(r.id_percakapan)) || [],
      })),
    });
  });

  router.put('/admin/alerts/:id/follow-up', authAdmin, async (req, res) => {
    if (!isPgInt4(req.params.id)) {
      return res.status(404).json({ message: 'Alert tidak ditemukan.' });
    }
    const id = Number(req.params.id);

    const updated = await db.withTransaction(async (client) => {
      const resAlert = await client.query(
        `UPDATE alert_admin
         SET status = 'DITINDAKLANJUTI', id_admin_penindak = $1, diperbarui_pada = NOW()
         WHERE id_alert = $2
         RETURNING *`,
        [req.admin.id_admin, id]
      );
      if (!resAlert.rows[0]) return null;
      await client.query(
        `UPDATE percakapan
         SET status = 'SELESAI', diperbarui_pada = NOW()
         WHERE id_percakapan = $1`,
        [resAlert.rows[0].id_percakapan]
      );
      return resAlert.rows[0];
    });

    if (!updated) {
      return res.status(404).json({ message: 'Alert tidak ditemukan.' });
    }
    return res.json({
      success: true,
      message: 'Alert ditandai sudah ditindaklanjuti.',
      data: updated,
    });
  });

  return router;
}
