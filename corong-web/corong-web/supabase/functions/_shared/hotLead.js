// Penilaian "prospek hot" dari isi chat (saklar organisasi prospek_chat).
// Hot = pelanggan sudah menunjukkan niat beli, bukan sekadar tanya harga. Komplain dan klaim bukan prospek.

const COMPLAINT = /\b(komplain|kompl[ae]in|complain|complaint|klaim|claim|kecewa|kesal|kesel|rusak|bocor|servis|service)\b/i;
const NEGATED = /\b(tidak|tdk|gak|ga|nggak|enggak|belum|blm|batal)\s+(jadi|mau|ingin|pesan|order|beli)\b/i;

// Dari pesan pelanggan.
const CUSTOMER_SIGNALS = [
  [/\b(mau|ingin|pengen|jadi|fix)\s+(pesan|order|beli|ambil|pasang)\b/i, "Mau pesan"],
  [/\b(survei|survey)\b/i, "Minta survei"],
  [/\b(penawaran|quotation|sph)\b/i, "Minta penawaran"],
  [/\b(dp|transfer|no(mor)?\.?\s*rek(ening)?)\b/i, "Tanya pembayaran"],
  [/\b(nomor|no\.?|hubungi(n)?|sambungkan|kontak)\b.{0,25}\b(marketing|sales|admin)(nya)?\b/i, "Minta marketing"],
  [/(maps\.app\.goo\.gl|goo\.gl\/maps|google\.[a-z.]+\/maps|maps\.google\.|\bshare\s?loc)/i, "Kirim lokasi"],
];

// Dari pesan bot atau agen: link WhatsApp marketing hanya dikirim saat pelanggan diteruskan.
const HANDOFF_LINK = /wa\.me\/62\d{8,13}/i;

export function hotReason(messages) {
  const inbound = messages.filter((m) => m.direction === "in").map((m) => String(m.body || ""));
  if (inbound.some((t) => COMPLAINT.test(t))) return "";
  for (let i = inbound.length - 1; i >= 0; i--) {
    if (NEGATED.test(inbound[i])) return "";
    for (const [re, label] of CUSTOMER_SIGNALS) if (re.test(inbound[i])) return label;
  }
  if (messages.some((m) => m.direction === "out" && HANDOFF_LINK.test(String(m.body || "")))) return "Diteruskan ke marketing";
  return "";
}
