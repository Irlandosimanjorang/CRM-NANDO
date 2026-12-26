// Supabase Edge Function: wa-cloud-webhook (26 Des 2026)
// Penerima webhook WhatsApp Cloud API (Meta) langsung, tanpa penyedia perantara.
//
// GET  : verifikasi langganan Meta (hub.mode, hub.verify_token, hub.challenge).
// POST : pesan masuk. Tanda tangan X-Hub-Signature-256 wajib cocok dengan WA_APP_SECRET.
//
// Aturan simpan: pesan hanya disimpan bila nomor pengirim ada di wa_lead_numbers untuk organisasi
// pemilik nomor bisnis (wa_connections). Nomor lain dibuang tanpa disimpan.
//
// Secret yang harus diisi di Supabase (fungsi menolak semua request bila belum ada):
//   WA_APP_SECRET    : App Secret dari aplikasi Meta
//   WA_VERIFY_TOKEN  : kata sandi acak yang sama dengan yang diisi di konfigurasi webhook Meta
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { safeEqual } from "../_shared/safeEqual.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const APP_SECRET = Deno.env.get("WA_APP_SECRET") ?? "";
const VERIFY_TOKEN = Deno.env.get("WA_VERIFY_TOKEN") ?? "";
const MAX_BODY = 3_000_000; // batas payload webhook Meta

const text = (s: string, status = 200) => new Response(s, { status, headers: { "Content-Type": "text/plain" } });

async function hmacHex(secret: string, data: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
  return "sha256=" + Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Nomor dari Meta sudah format internasional (tanpa +). Simpan digit saja.
const normPhone = (raw: unknown): string => String(raw ?? "").replace(/\D/g, "");

Deno.serve(async (req) => {
  // Verifikasi langganan dari Meta.
  if (req.method === "GET") {
    const url = new URL(req.url);
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token") ?? "";
    const challenge = url.searchParams.get("hub.challenge") ?? "";
    if (!VERIFY_TOKEN) return text("Belum dikonfigurasi", 503);
    if (mode === "subscribe" && safeEqual(token, VERIFY_TOKEN)) return text(challenge);
    return text("Forbidden", 403);
  }

  if (req.method !== "POST") return text("Method not allowed", 405);
  if (!APP_SECRET || !SUPABASE_URL || !SERVICE_ROLE_KEY) return text("Belum dikonfigurasi", 503);

  const raw = new Uint8Array(await req.arrayBuffer());
  if (raw.byteLength === 0 || raw.byteLength > MAX_BODY) return text("Bad request", 400);

  // Tanda tangan wajib cocok. Tanpa ini, siapa pun bisa mengirim pesan palsu.
  const sigHeader = req.headers.get("x-hub-signature-256") ?? "";
  const expected = await hmacHex(APP_SECRET, raw);
  if (!safeEqual(sigHeader, expected)) return text("Forbidden", 403);

  let payload: any;
  try { payload = JSON.parse(new TextDecoder().decode(raw)); } catch { return text("Bad request", 400); }
  if (payload?.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) return text("ok");

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });

  for (const entry of payload.entry) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value;
      const phoneNumberId = String(value?.metadata?.phone_number_id ?? "");
      if (!phoneNumberId || !Array.isArray(value?.messages)) continue;

      // Nomor bisnis ini milik organisasi mana?
      const { data: conn } = await admin.from("wa_connections").select("org_id").eq("phone_number_id", phoneNumberId).maybeSingle();
      if (!conn) continue;

      for (const m of value.messages) {
        const phone = normPhone(m?.from);
        if (!phone || !m?.id) continue;

        // Hanya nomor yang didaftarkan marketing yang disimpan.
        const { data: reg } = await admin.from("wa_lead_numbers")
          .select("user_id").eq("org_id", conn.org_id).eq("phone", phone).maybeSingle();
        if (!reg) continue;

        const body = m.type === "text" ? String(m.text?.body ?? "") : `[${m.type ?? "pesan"}]`;
        const sentAt = m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : new Date().toISOString();

        const { error } = await admin.from("wa_messages").upsert(
          { org_id: conn.org_id, user_id: reg.user_id, phone, direction: "in", body, wa_message_id: String(m.id), sent_at: sentAt },
          { onConflict: "wa_message_id", ignoreDuplicates: true },
        );
        if (error) console.error("wa_messages insert gagal:", error.message);
      }
    }
  }

  return text("ok");
});
