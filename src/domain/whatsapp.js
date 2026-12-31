const BOT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const BOT_OUTBOUND_TTL_MS = 30 * 1000;
// shortcut: in-memory WA session & outbound echo tracker per process; website escalations also fall back to percakapan table
const botInitiatedSessions = new Map();
const closedBotSessions = new Map();
const recentBotMessageIds = new Map();
const recentBotTexts = new Map();

export function normalizeWaNumber(raw) {
  let digits = String(raw || '')
    .split(/[:@]/)[0]
    .replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  else if (digits.startsWith('8')) digits = `62${digits}`;
  return digits.length >= 8 ? digits : '';
}

export function maskWaNumber(raw) {
  const digits = normalizeWaNumber(raw);
  if (!digits) return '***';
  if (digits.length <= 7) return `+${digits.slice(0, 3)}****`;
  return `+${digits.slice(0, 5)}****${digits.slice(-3)}`;
}

function pruneMap(map, now) {
  if (map.size <= 2000) return;
  for (const [k, exp] of map.entries()) {
    if (exp <= now) map.delete(k);
  }
}

export function markBotInitiated(to, ttlMs = BOT_SESSION_TTL_MS) {
  const number = normalizeWaNumber(to);
  if (!number) return;
  const now = Date.now();
  pruneMap(botInitiatedSessions, now);
  closedBotSessions.delete(number);
  botInitiatedSessions.set(number, now + ttlMs);
}

export function isBotInitiated(from) {
  const number = normalizeWaNumber(from);
  if (!number) return false;
  const exp = botInitiatedSessions.get(number);
  if (!exp) return false;
  if (exp <= Date.now()) {
    botInitiatedSessions.delete(number);
    return false;
  }
  return true;
}

export function isBotSessionClosed(from) {
  const number = normalizeWaNumber(from);
  if (!number) return false;
  const exp = closedBotSessions.get(number);
  if (!exp) return false;
  if (exp <= Date.now()) {
    closedBotSessions.delete(number);
    return false;
  }
  return true;
}

export function endBotSession(from) {
  const number = normalizeWaNumber(from);
  if (!number) return;
  const now = Date.now();
  pruneMap(closedBotSessions, now);
  botInitiatedSessions.delete(number);
  closedBotSessions.set(number, now + BOT_SESSION_TTL_MS);
}

function rememberBotOutbound({ messageId, text }) {
  const now = Date.now();
  const exp = now + BOT_OUTBOUND_TTL_MS;
  if (messageId) {
    pruneMap(recentBotMessageIds, now);
    recentBotMessageIds.set(String(messageId), exp);
  }
  const cleanText = String(text || '').trim();
  if (cleanText) {
    pruneMap(recentBotTexts, now);
    recentBotTexts.set(cleanText, exp);
  }
}

export function isBotOutboundMessage({ messageId, text } = {}) {
  const now = Date.now();
  if (messageId) {
    const exp = recentBotMessageIds.get(String(messageId));
    if (exp && exp > now) return true;
    if (exp) recentBotMessageIds.delete(String(messageId));
  }
  const cleanText = String(text || '').trim();
  if (cleanText) {
    const exp = recentBotTexts.get(cleanText);
    if (exp && exp > now) return true;
    if (exp) recentBotTexts.delete(cleanText);
  }
  return false;
}

export function formatRupiah(amount) {
  return `Rp ${Math.round(Number(amount || 0)).toLocaleString('id-ID')}`;
}

export function formatOrderStatusLabel(status, metodeTerima) {
  switch (status) {
    case 'BARU':
      return 'Pesanan Diterima';
    case 'DIPROSES':
      return 'Sedang Diproses';
    case 'DIKIRIM_SIAP_DIAMBIL':
      return metodeTerima === 'AMBIL_SENDIRI'
        ? 'Siap Diambil di Kolam'
        : 'Dalam Pengiriman';
    case 'SELESAI':
      return 'Selesai';
    case 'DIBATALKAN':
      return 'Dibatalkan';
    default:
      return String(status || '-');
  }
}

export function formatPayStatusLabel(statusBayar) {
  switch (statusBayar) {
    case 'TERBAYAR':
      return 'Terbayar (Lunas)';
    case 'BELUM_DIBAYAR':
      return 'Belum Dibayar';
    case 'GAGAL':
      return 'Gagal / Kedaluwarsa';
    case 'DIKEMBALIKAN':
      return 'Dikembalikan';
    default:
      return String(statusBayar || '-');
  }
}

export function formatDateWib(iso, timeZone = 'Asia/Jakarta') {
  if (!iso) return '-';
  return (
    new Date(iso).toLocaleString('id-ID', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZone,
    }) + ' WIB'
  );
}

// Mengirim pesan WhatsApp lewat Evolution API (atau fallback WA_WEBHOOK_URL).
// Tidak pernah melempar error ke caller agar transaksi inti tidak terganggu saat WA reconnect.
export async function sendWhatsAppText(waConfig = {}, to, text, opts = {}) {
  const rawTo = String(to || '').trim();
  const isLid = rawTo.endsWith('@lid');
  const number = isLid ? rawTo : normalizeWaNumber(rawTo);
  if (!number || !text) return false;
  const shouldInitiate = opts.initiateSession !== false && !isLid;

  // Catat teks keluar sebelum HTTP selesai agar echo webhook fromMe tidak salah dianggap balasan manual admin
  rememberBotOutbound({ text });

  if (typeof waConfig.waSender === 'function') {
    await waConfig.waSender({ number, text });
    if (shouldInitiate) markBotInitiated(number);
    return true;
  }

  const { evolutionApiUrl, evolutionApiKey, evolutionInstance, waWebhookUrl, waApiToken } =
    waConfig;

  if (evolutionApiUrl && evolutionApiKey && evolutionInstance) {
    try {
      const url = `${evolutionApiUrl}/message/sendText/${encodeURIComponent(evolutionInstance)}`;
      const res = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        headers: {
          'Content-Type': 'application/json',
          apikey: evolutionApiKey,
        },
        body: JSON.stringify({ number, text }),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        console.warn(
          `Evolution API sendText gagal (${res.status}) untuk ${number}:`,
          errBody.slice(0, 300)
        );
      } else {
        const payload = await res.json().catch(() => null);
        if (payload?.key?.id) rememberBotOutbound({ messageId: payload.key.id });
        if (shouldInitiate) markBotInitiated(number);
      }
      return res.ok;
    } catch (err) {
      console.warn('Evolution API sendText error:', err.message);
      return false;
    }
  }

  if (waWebhookUrl) {
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (waApiToken) headers.Authorization = `Bearer ${waApiToken}`;
      const res = await fetch(waWebhookUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
        headers,
        body: JSON.stringify({ target: number, message: text }),
      });
      if (res.ok && shouldInitiate) markBotInitiated(number);
      return res.ok;
    } catch (err) {
      console.warn('WA webhook send error:', err.message);
      return false;
    }
  }

  return false;
}

// Mengirim gambar + caption lewat Evolution API /message/sendMedia (fallback teks bila gagal)
export async function sendWhatsAppImage(
  waConfig = {},
  to,
  { buffer, mimetype, fileName = 'bukti.jpg', caption = '' } = {},
  opts = {}
) {
  const rawTo = String(to || '').trim();
  const isLid = rawTo.endsWith('@lid');
  const number = isLid ? rawTo : normalizeWaNumber(rawTo);
  if (!number) return false;
  const shouldInitiate = opts.initiateSession !== false && !isLid;

  if (caption) rememberBotOutbound({ text: caption });

  if (typeof waConfig.waSender === 'function') {
    await waConfig.waSender({
      number,
      text: caption,
      mimetype,
      fileName,
      mediaBase64: Buffer.isBuffer(buffer) ? buffer.toString('base64') : null,
    });
    if (shouldInitiate) markBotInitiated(number);
    return true;
  }

  const { evolutionApiUrl, evolutionApiKey, evolutionInstance } = waConfig;
  if (evolutionApiUrl && evolutionApiKey && evolutionInstance && Buffer.isBuffer(buffer)) {
    try {
      const url = `${evolutionApiUrl}/message/sendMedia/${encodeURIComponent(evolutionInstance)}`;
      const res = await fetch(url, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
        headers: {
          'Content-Type': 'application/json',
          apikey: evolutionApiKey,
        },
        body: JSON.stringify({
          number,
          mediatype: 'image',
          mimetype: mimetype || 'image/jpeg',
          caption,
          media: buffer.toString('base64'),
          fileName,
        }),
      });
      if (res.ok) {
        const payload = await res.json().catch(() => null);
        if (payload?.key?.id) rememberBotOutbound({ messageId: payload.key.id });
        if (shouldInitiate) markBotInitiated(number);
        return true;
      }
      const errBody = await res.text().catch(() => '');
      console.warn(
        `Evolution API sendMedia gagal (${res.status}) untuk ${number}:`,
        errBody.slice(0, 300)
      );
    } catch (err) {
      console.warn('Evolution API sendMedia error:', err.message);
    }
  }

  // Fallback ke teks agar admin tetap menerima notifikasi jika sendMedia gagal
  if (caption) return sendWhatsAppText(waConfig, to, caption, opts);
  return false;
}

export function formatPaymentPaidMessage(order, timeZone = 'Asia/Jakarta') {
  const lines = [
    `✅ *Pembayaran Diterima — Ratna Farm*`,
    '',
    `Halo *${order.nama_penerima}*, pembayaran QRIS untuk pesanan Anda telah lunas.`,
    `• ID Pesanan: *#${order.id_pesanan}*`,
    `• Total: *${formatRupiah(order.total)}*`,
  ];
  if (order.is_preorder && order.estimasi_siap) {
    lines.push(`• Estimasi Siap (Pre-Order): *${formatDateWib(order.estimasi_siap, timeZone)}*`);
  }
  lines.push(
    '',
    'Kami akan memberi kabar lagi saat pesanan mulai diproses dan dikirim. Anda juga bisa balas chat ini dengan kode pesanan kapan saja untuk cek status.'
  );
  return lines.join('\n');
}

export function formatOrderStatusUpdateMessage(order, statusBaru, catatan) {
  const ambil = order.metode_terima === 'AMBIL_SENDIRI';
  let judul = '';
  let info = '';

  if (statusBaru === 'DIPROSES') {
    judul = '🐟 *Pesanan Sedang Diproses*';
    info = 'Tim Ratna Farm sedang menyiapkan pesanan ikan segar/marinasi Anda dari kolam bioflok.';
  } else if (statusBaru === 'DIKIRIM_SIAP_DIAMBIL') {
    judul = ambil ? '📦 *Pesanan Siap Diambil*' : '🚚 *Pesanan Dalam Pengiriman*';
    info = ambil
      ? 'Pesanan Anda sudah siap diambil langsung di Kolam Ratna Farm.'
      : 'Kurir berpendingin Ratna Farm sedang mengantar pesanan menuju alamat Anda.';
  } else if (statusBaru === 'SELESAI') {
    judul = '🎉 *Pesanan Selesai*';
    info = 'Terima kasih sudah berbelanja di Ratna Farm! Semoga ikannya segar dan nikmat.';
  } else if (statusBaru === 'DIBATALKAN') {
    judul = '❌ *Pesanan Dibatalkan*';
    info = 'Pesanan Anda telah dibatalkan. Silakan balas chat ini bila butuh bantuan.';
  } else {
    judul = `ℹ️ *Update Status Pesanan*`;
    info = `Status terbaru: ${formatOrderStatusLabel(statusBaru, order.metode_terima)}.`;
  }

  const lines = [
    judul,
    '',
    `Halo *${order.nama_penerima}*,`,
    info,
    '',
    `• ID Pesanan: *#${order.id_pesanan}*`,
    `• Status: *${formatOrderStatusLabel(statusBaru, order.metode_terima)}*`,
  ];
  if (catatan) lines.push(`• Catatan: ${catatan}`);
  return lines.join('\n');
}

export function formatOrderTrackingReply(order, timeZone = 'Asia/Jakarta') {
  const statusTeks = formatOrderStatusLabel(order.status_pesanan, order.metode_terima);
  const bayarTeks = formatPayStatusLabel(order.status_bayar);
  const metodeTeks =
    order.metode_terima === 'AMBIL_SENDIRI' ? 'Ambil Sendiri di Kolam' : 'Diantar (Jabodetabek)';

  const lines = [
    `📦 *Status Pesanan #${order.id_pesanan}*`,
    '',
    `• Penerima: ${order.nama_penerima}`,
    `• Status Pesanan: *${statusTeks}*`,
    `• Pembayaran: *${bayarTeks}*`,
    `• Penerimaan: ${metodeTeks}`,
  ];

  if (order.is_preorder) {
    lines.push(
      `• Pre-Order: ${
        order.estimasi_siap
          ? `Estimasi siap ${formatDateWib(order.estimasi_siap, timeZone)}`
          : 'Estimasi siap dihitung setelah lunas'
      }`
    );
  }

  if (Array.isArray(order.items) && order.items.length > 0) {
    lines.push('', '*Rincian Item:*');
    for (const it of order.items) {
      lines.push(`- ${it.nama} (${Number(it.jumlah_kg)} kg): ${formatRupiah(it.subtotal)}`);
    }
  }

  lines.push(
    '',
    `• Ongkir: ${Number(order.biaya_ongkir) === 0 ? 'Gratis' : formatRupiah(order.biaya_ongkir)}`,
    `• Total: *${formatRupiah(order.total)}*`
  );

  if (
    order.status_pesanan !== 'DIBATALKAN' &&
    (order.status_bayar === 'BELUM_DIBAYAR' || order.status_bayar === 'GAGAL')
  ) {
    lines.push('', '⚠️ Pesanan menunggu pembayaran QRIS. Silakan selesaikan lewat halaman Lacak Pesanan di website.');
  }

  return lines.join('\n');
}

export function formatAdminAlertMessage({ nama, kontak, ringkasan, alasan, kanal }) {
  return [
    `🔔 *Alert Calon Mitra (${kanal})*`,
    `• Alasan: ${alasan === 'MINTA_DIHUBUNGI' ? 'Minta Dihubungi Admin' : 'Pertanyaan Belum Terjawab'}`,
    `• Nama: ${nama}`,
    `• WhatsApp: ${kontak}`,
    `• Pertanyaan: ${ringkasan}`,
  ].join('\n');
}

export function formatCustomerFollowUpMessage({ nama, ringkasan, alasan }) {
  const safeSummary = String(ringkasan || '')
    .replace(/(?:https?:\/\/|www\.)\S+/gi, '[tautan dihapus]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

  const pembuka =
    alasan === 'MINTA_DIHUBUNGI'
      ? 'Kami menerima permintaan Anda dari website Ratna Farm untuk dihubungi admin.'
      : 'Kami menerima pertanyaan Anda dari website Ratna Farm.';

  const lines = [`Halo *${nama}* 👋`, '', pembuka];
  if (safeSummary && safeSummary.toLowerCase() !== 'minta dihubungi admin') {
    lines.push(`• Topik: _${safeSummary}_`);
  }
  lines.push(
    '',
    'Admin Ratna Farm akan segera melanjutkan percakapan lewat chat WhatsApp ini.',
    'Sambil menunggu, Anda juga bisa langsung membalas pesan ini, ketik *menu*, atau kirim kode pesanan (`RF-...`) untuk cek status pesanan. 🐟'
  );
  return lines.join('\n');
}

export function formatRegisterOtpMessage({ nama, otp, ttlMinutes = 5 }) {
  return [
    `🔐 *Kode OTP Pendaftaran — Ratna Farm*`,
    '',
    `Halo *${nama}*, kode verifikasi akun Anda adalah:`,
    '',
    `*${otp}*`,
    '',
    `Kode berlaku selama *${ttlMinutes} menit*. Jangan bagikan kode ini kepada siapa pun, termasuk pihak yang mengaku dari Ratna Farm.`,
  ].join('\n');
}

export function formatResetPasswordOtpMessage({ nama, otp, ttlMinutes = 5 }) {
  return [
    `🔑 *Kode OTP Reset Password — Ratna Farm*`,
    '',
    `Halo *${nama}*, kode verifikasi untuk mengatur ulang password akun Anda adalah:`,
    '',
    `*${otp}*`,
    '',
    `Kode berlaku selama *${ttlMinutes} menit*. Abaikan pesan ini jika Anda tidak meminta reset password, dan jangan bagikan kode ini kepada siapa pun.`,
  ].join('\n');
}

export function formatCheckoutOtpMessage({ nama, otp, ttlMinutes = 5 }) {
  return [
    `🔐 *Kode OTP Verifikasi Pesanan — Ratna Farm*`,
    '',
    `Halo *${nama}*, masukkan kode berikut di halaman Checkout untuk memverifikasi nomor WhatsApp dan membuat pesanan Anda:`,
    '',
    `*${otp}*`,
    '',
    `Kode berlaku selama *${ttlMinutes} menit*. Abaikan pesan ini jika Anda tidak sedang memesan di Ratna Farm.`,
  ].join('\n');
}

export function formatAdminPaymentProofMessage(order) {
  return [
    `💳 *Bukti Pembayaran Masuk — Ratna Farm*`,
    '',
    `• ID Pesanan: *#${order.id_pesanan}*`,
    `• Pemesan: ${order.nama_penerima}`,
    `• WhatsApp: ${order.no_kontak}`,
    `• Total: *${formatRupiah(order.total)}*`,
    '',
    'Mohon cek mutasi QRIS merchant lalu klik *Konfirmasi Lunas* atau *Tolak Bukti* di Panel Admin.',
  ].join('\n');
}

export function formatCustomerProofSubmittedMessage(order) {
  return [
    `🧾 *Pesanan & Bukti Pembayaran Diterima — Ratna Farm*`,
    '',
    `Halo *${order.nama_penerima}*, terima kasih! Pesanan dan bukti transfer Anda sudah kami terima.`,
    `• ID Pesanan: *#${order.id_pesanan}*`,
    `• Total: *${formatRupiah(order.total)}*`,
    `• Status: *Menunggu Verifikasi Admin*`,
    '',
    'Admin akan segera memverifikasi pembayaran Anda dan mengirimkan konfirmasi lewat WhatsApp ini. Simpan kode pesanan di atas — Anda bisa mengirim kodenya kapan saja di chat ini atau lewat menu *Lacak Pesanan* di website untuk cek status terbaru.',
  ].join('\n');
}

export function formatPaymentRejectedMessage(order, catatan) {
  const lines = [
    `⚠️ *Bukti Pembayaran Perlu Diperbaiki — Ratna Farm*`,
    '',
    `Halo *${order.nama_penerima}*, bukti transfer untuk pesanan *#${order.id_pesanan}* belum dapat kami verifikasi.`,
  ];
  if (catatan) lines.push(`• Catatan admin: _${catatan}_`);
  lines.push(
    '',
    'Silakan buka menu *Lacak Pesanan* di website dengan kode di atas untuk mengunggah ulang bukti pembayaran Anda.'
  );
  return lines.join('\n');
}
