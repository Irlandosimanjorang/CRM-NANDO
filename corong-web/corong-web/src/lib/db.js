import { supabase } from "./supabaseClient";
import { getIndustryTemplate, CUSTOM_FIELD_KEYS } from "./industryTemplates";
import { todayISO, normalizePeopleForSave, limitMulti } from "./helpers";
import { compressImage } from "./imageCompress";

// Sesi login habis (token kedaluwarsa) bikin getUser() balikin user null, dan
// `.data.user.id` langsung meledak dengan "reading 'id'" yang gak jelas buat user.
// Helper ini ngelempar pesan yang bisa dipahami dan minta user login ulang.
async function currentUserId() {
  const { data } = await supabase.auth.getUser();
  if (!data?.user) throw new Error("Sesi login habis. Muat ulang halaman lalu login lagi.");
  return data.user.id;
}

// Bersihin kolom telepon/WA: cuma boleh angka + karakter pemisah wajar (+, -, spasi,
// koma, slash, kurung). Nama/label kayak "Admin 1:" otomatis kebuang, sisa nomornya
// digabung dipisah koma. Dipake di semua jalur nulis lead (manual, import Excel).
function sanitizePhone(raw) {
  if (!raw) return "";
  const matches = String(raw).match(/(\+?\d[\d\-\s]{5,}\d)/g) || [];
  const cleaned = matches.map((m) => m.replace(/\s+/g, "").trim()).filter(Boolean);
  return cleaned.join(", ");
}

// ---- ORGANISASI ----
let cachedOrgId = null;
export async function getMyOrgId() {
  if (cachedOrgId) return cachedOrgId;
  const { data, error } = await supabase.rpc("ensure_my_org");
  if (error) throw error;
  cachedOrgId = data;
  return cachedOrgId;
}
export function clearOrgCache() { cachedOrgId = null; }

export async function getMyOrg() {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("organizations").select("*").eq("id", orgId).single();
  if (error) throw error;
  return data;
}

// Simpen pilihan industri org (dipilih sekali pas onboarding lewat IndustryPicker,
// nentuin template pipeline default + label field yang dipake di seluruh CRM).
export async function setOrgIndustry(industryKey) {
  const orgId = await getMyOrgId();
  const { error } = await supabase.from("organizations").update({ industry: industryKey }).eq("id", orgId);
  if (error) throw error;
}

// ---- MODE DEMO INDUSTRI (khusus admin platform) ----
// Beda dari setOrgIndustry biasa (yang cuma dipake SEKALI pas onboarding),
// fungsi ini boleh dipanggil BERKALI-KALI - buat Nando nunjukin "framework"
// tiap industri pas lagi pitching ke calon klien. Selain ganti industry,
// pipeline stages-nya juga ikut di-RESET total sesuai template industri baru
// (bukan cuma label field yang berubah) - biar keliatan strukturnya beneran,
// bukan cuma kosmetik doang.
export async function switchDemoIndustry(industryKey) {
  const orgId = await getMyOrgId();
  const uid = await currentUserId();
  // custom_field_labels ikut dikosongkan: label custom dari import industri
  // sebelumnya (misal "Consumption" dari PVC) gak boleh kebawa ke industri baru.
  const { error: orgErr } = await supabase.from("organizations").update({ industry: industryKey, custom_field_labels: {} }).eq("id", orgId);
  if (orgErr) throw orgErr;

  const tpl = getIndustryTemplate(industryKey);
  const { data: rows } = await supabase.from("stages").select("id");
  if (rows?.length) await supabase.from("stages").delete().in("id", rows.map((r) => r.id));
  const payload = tpl.stages.map((s, i) => ({ user_id: uid, org_id: orgId, key: s.key, label: s.label, hex: s.hex, type: s.type, position: i }));
  const { error: stagesErr } = await supabase.from("stages").insert(payload);
  if (stagesErr) throw stagesErr;
}

// Lewat edge function (service role) - bukan cuma query settings.
// community_display_name doang, tapi FALLBACK ke email anggota kalau
// mereka belum pernah ngisi nama profil (misal join lewat kode invite
// tanpa lewat wizard signup lengkap). Client biasa gak bisa baca email
// anggota LAIN (RLS gak ngasih akses ke auth.users), makanya butuh
// service role - sebelumnya nama yang "belum diisi" jatuh ke potongan
// UUID mentah ("Anggota 45dadf81") yang gak kebaca sama sekali.
// Rekap aktivitas tim (tab "Tim", 30 Sep 2026) - khusus owner/manager
// Enterprise, dicek ulang di RPC-nya. Balikin { members: [...], feed: [...] }.
// Riwayat perpindahan tahap seluruh lead org, urut waktu. Dipakai untuk jejak tahap di tab Deal.
export async function getStageHistory() {
  const PAGE_SIZE = 1000;
  let rows = [];
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from("lead_stage_changes")
      .select("lead_id, from_stage, to_stage, changed_at")
      .order("changed_at", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows = rows.concat(data || []);
    if (!data || data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return rows;
}

// Deal (lead menang dengan tanggal deal di rentang from..to, format YYYY-MM-DD) langsung dari server.
// Sumber yang sama dengan Rekap aktivitas tim, supaya angka Report tidak bergantung pada daftar lead di aplikasi.
export async function getDealsRange(from, to) {
  const { data, error } = await supabase.rpc("get_deals_range", { p_from: from, p_to: to });
  if (error) throw error;
  return data || [];
}

// Omzet per produk dalam rentang tanggal (YYYY-MM-DD): [{ produk, deals, omzet }].
export async function getProductBreakdown(from, to) {
  const { data, error } = await supabase.rpc("get_product_breakdown", { p_from: from, p_to: to });
  if (error) throw error;
  return data || [];
}

// Transaksi deal per rentang tanggal (YYYY-MM-DD), per transaksi: { tx_id, lead_id, pic, deal_date, deal_value }.
// Lead menang tanpa transaksi muncul sekali dengan deal_value dan deal_date lead.
export async function getDealEntries(from, to) {
  const { data, error } = await supabase.rpc("get_deal_entries", { p_from: from, p_to: to });
  if (error) throw error;
  return data || [];
}

export async function getTeamActivity(from, to) {
  const { data, error } = await supabase.rpc("get_team_activity", { p_from: from.toISOString(), p_to: to.toISOString() });
  if (error) throw error;
  return data || { members: [], feed: [] };
}

// Timeline aktivitas tim per rentang (dipake buat 1 hari yang diklik di strip
// 7 hari) + jumlah aktivitas per hari (kalender WIB). Sama, khusus
// owner/manager Enterprise - dicek ulang di RPC.
export async function getTeamFeed(from, to, limit = 200) {
  const { data, error } = await supabase.rpc("get_team_feed", { p_from: from.toISOString(), p_to: to.toISOString(), p_limit: limit });
  if (error) throw error;
  return data || [];
}
// Catatan progress satu anggota di rentang waktu, beserta nama lead-nya
// (2 Okt 2026) - dipakai jendela "Lead di-update" di tab Team. RLS
// progress_notes: owner/manager bisa membaca catatan seluruh org.
export async function getMemberNotes(userId, from, to) {
  const { data, error } = await supabase
    .from("progress_notes")
    .select("id, lead_id, text, created_at, leads(name)")
    .eq("user_id", userId)
    .gte("created_at", from.toISOString())
    .lt("created_at", to.toISOString())
    .not("text", "ilike", "Check-in GPS terverifikasi%")
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw error;
  return data || [];
}

export async function getTeamActivityDays(days = 7) {
  const { data, error } = await supabase.rpc("get_team_activity_days", { p_days: days });
  if (error) throw error;
  return data || [];
}

// ---- Kontrak & termin pembayaran per lead (Enterprise, 30 Sep 2026). RLS
// payment_terms: owner/manager semua, sales cuma lead yang dia pegang.
export async function getPaymentTerms(leadId) {
  const { data, error } = await supabase.from("payment_terms").select("*").eq("lead_id", leadId).order("position").order("created_at");
  if (error) throw error;
  return data || [];
}
export async function addPaymentTerm(leadId, term) {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("payment_terms").insert({ org_id: orgId, lead_id: leadId, ...term }).select().single();
  if (error) throw error;
  return data;
}
export async function updatePaymentTerm(id, patch) {
  const { data, error } = await supabase.from("payment_terms").update(patch).eq("id", id).select().single();
  if (error) throw error;
  return data;
}
export async function deletePaymentTerm(id) {
  const { error } = await supabase.from("payment_terms").delete().eq("id", id);
  if (error) throw error;
}
// Target & forecast team (tab Team). month = tanggal 1 bulan itu (YYYY-MM-01).
export async function getTeamTargets(month) {
  const { data, error } = await supabase.rpc("get_team_targets", { p_month: month });
  if (error) throw error;
  return data || [];
}
export async function setSalesTarget(userId, month, amount) {
  const orgId = await getMyOrgId();
  const { error } = await supabase.from("sales_targets").upsert(
    { org_id: orgId, user_id: userId, month, amount, updated_at: new Date().toISOString() },
    { onConflict: "org_id,user_id,month" }
  );
  if (error) throw error;
}

// Rincian kontrak per proyek (lead yang punya termin) - dipake kartu
// "Kontrak & Pembayaran" di tab Team (tab Berjalan / Selesai).
export async function getTeamContracts() {
  const { data, error } = await supabase.rpc("get_team_contracts");
  if (error) throw error;
  return data || [];
}

export async function getOrgMembers() {
  const { data, error } = await supabase.functions.invoke("get-org-members");
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data || [];
}

// Sistem komisi (Enterprise, 18 Sep 2026, permintaan Nando) - rate komisi
// per anggota (% dari nilai deal). RLS di tabel member_commissions sendiri
// yang negakin siapa boleh liat/ubah apa (owner/manager liat semua rate di
// org-nya, sales_rep cuma liat rate DIRINYA SENDIRI, cuma owner/manager
// yang boleh ubah) - gak perlu edge function, langsung lewat client biasa.
export async function getMemberCommissions() {
  const { data, error } = await supabase.from("member_commissions").select("user_id, commission_rate_pct");
  if (error) throw error;
  return data || [];
}
export async function setMemberCommissionRate(userId, ratePct) {
  const orgId = await getMyOrgId();
  const uid = await currentUserId();
  const { error } = await supabase
    .from("member_commissions")
    .upsert({ org_id: orgId, user_id: userId, commission_rate_pct: ratePct, updated_by: uid, updated_at: new Date().toISOString() }, { onConflict: "org_id,user_id" });
  if (error) throw error;
}

export async function createInviteCode(role = "sales_rep") {
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  const code = Array.from({ length: 6 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 32)]).join("");
  const expires = new Date(Date.now() + 60 * 60000).toISOString(); // 1 jam
  const { error } = await supabase.from("org_invite_codes").insert({ code, org_id: orgId, created_by: uid, role, expires_at: expires });
  if (error) throw error;
  return { code, expires_at: expires };
}

export async function getPendingInviteCodes() {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase
    .from("org_invite_codes")
    .select("*")
    .eq("org_id", orgId)
    .is("used_by", null)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function revokeInviteCode(code) {
  const { error } = await supabase.from("org_invite_codes").delete().eq("code", code);
  if (error) throw error;
}

export async function redeemInviteCode(code) {
  const { data, error } = await supabase.rpc("redeem_invite_code", { p_code: code });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  clearOrgCache();
  return data;
}

export async function getMyRole() {
  const uid = await currentUserId();
  const { data, error } = await supabase.from("organization_members").select("role").eq("user_id", uid).maybeSingle();
  if (error) throw error;
  return data?.role || null;
}

// Aggregat performa SELURUH org (bukan cuma lead milik user ini) - dipake
// buat kasih sales_rep di plan Enterprise gambaran performa perusahaan
// secara umum, tanpa perlu buka data lead individual sales lain (RPC
// SECURITY DEFINER nentuin org_id dari auth.uid() sendiri, gak nerima
// org_id dari client, jadi gak mungkin nyasar ke org lain).
export async function getOrgDashboardStats() {
  const { data, error } = await supabase.rpc("get_org_dashboard_stats");
  if (error) throw error;
  return data;
}

// Kartu Performa Perusahaan buat sales Enterprise: angka perusahaan bulan
// ini, target perusahaan, kontribusi & target pribadi, tren revenue 6 bulan.
export async function getSalesCompanyView() {
  const { data, error } = await supabase.rpc("get_sales_company_view");
  if (error) throw error;
  return data;
}

// ---- APPROVAL GATE (Enterprise) - sales_rep butuh persetujuan owner/manager
// buat hapus lead atau export data, biar data tim gak bisa dibawa kabur atau
// dihapus sepihak tanpa sepengetahuan owner. ----
export async function requestApproval(action_type, payload = {}) {
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  const { data, error } = await supabase
    .from("approval_requests")
    .insert({ org_id: orgId, requested_by: uid, action_type, payload })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// Request approval PALING BARU milik user ini sendiri buat 1 jenis aksi -
// dipake sales_rep buat ngecek "request gua udah di-approve belum".
export async function getMyLatestApproval(action_type) {
  const uid = await currentUserId();
  const { data, error } = await supabase
    .from("approval_requests")
    .select("*")
    .eq("requested_by", uid)
    .eq("action_type", action_type)
    .order("requested_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

export async function markApprovalUsed(id) {
  const { error } = await supabase.from("approval_requests").update({ status: "used" }).eq("id", id);
  if (error) throw error;
}

// Buat owner/manager - daftar request yang masih nunggu keputusan di org-nya.
export async function getPendingApprovals() {
  const { data, error } = await supabase
    .from("approval_requests")
    .select("*")
    .eq("status", "pending")
    .order("requested_at", { ascending: false });
  if (error) throw error;
  const rows = data || [];
  if (!rows.length) return rows;
  const userIds = [...new Set(rows.map((r) => r.requested_by))];
  const { data: settingsRows } = await supabase.from("settings").select("user_id, community_display_name").in("user_id", userIds);
  const nameByUid = {};
  for (const s of settingsRows || []) nameByUid[s.user_id] = s.community_display_name;
  return rows.map((r) => ({ ...r, requester_name: nameByUid[r.requested_by] || null }));
}

// Marketing (sales_rep) Enterprise meminta hapus semua lead miliknya; owner/manager menyetujui di Pengaturan.
export async function requestDeleteAllMyLeads() {
  const { data, error } = await supabase.rpc("request_delete_all_my_leads");
  if (error) throw error;
  return data; // { id, count }
}

export async function decideApproval(id, approve) {
  const { data: reqRow, error: fErr } = await supabase.from("approval_requests").select("*").eq("id", id).single();
  if (fErr) throw fErr;
  if (approve && reqRow.action_type === "delete_all_my_leads") {
    // Fungsi database memindahkan lead pemohon ke Recycle Bin dan menandai permintaan disetujui sekaligus.
    const { error } = await supabase.rpc("approve_delete_all_my_leads", { p_request: id });
    if (error) throw error;
    return;
  }
  if (approve && reqRow.action_type === "delete_lead" && reqRow.payload?.lead_id) {
    await deleteLead(reqRow.payload.lead_id);
  }
  if (approve && reqRow.action_type === "delete_competitor" && reqRow.payload?.competitor_id) {
    await deleteCompetitor(reqRow.payload.competitor_id);
  }
  const uid = await currentUserId();
  const { error } = await supabase
    .from("approval_requests")
    .update({ status: approve ? "approved" : "denied", decided_by: uid, decided_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw error;
}

export async function removeMember(memberId) {
  const { data: member, error: mErr } = await supabase
    .from("organization_members")
    .select("user_id, org_id")
    .eq("id", memberId)
    .single();
  if (mErr) throw mErr;

  // Leads yang tadinya assigned_to anggota ini dibalikin ke OWNER org, biar
  // gak nyangkut nunjuk ke uid yang udah gak ada di tim lagi begitu dia
  // dikeluarin (datanya sendiri aman - RLS owner tetep liat semua lead - tapi
  // gak ada satu pun sales rep aktif yang "pegang" lead itu lagi kalau
  // dibiarin nunjuk ke mantan anggota).
  const { data: org, error: oErr } = await supabase
    .from("organizations")
    .select("owner_user_id")
    .eq("id", member.org_id)
    .single();
  if (oErr) throw oErr;

  if (org?.owner_user_id && org.owner_user_id !== member.user_id) {
    const { error: reassignErr } = await supabase
      .from("leads")
      .update({ assigned_to: org.owner_user_id })
      .eq("org_id", member.org_id)
      .eq("assigned_to", member.user_id);
    if (reassignErr) throw reassignErr;
  }

  const { error } = await supabase.from("organization_members").delete().eq("id", memberId);
  if (error) throw error;
}

// Naikin/turunin role anggota (sales_rep <-> manager) - dulu gak ada satupun
// cara buat bikin "manager" beneran (invite selalu hardcode sales_rep, dan
// gak ada policy UPDATE di organization_members sama sekali), padahal
// approval-gate & RLS leads udah lama nyebut "owner/manager" berkali-kali.
export async function updateMemberRole(memberId, role) {
  const { error } = await supabase.from("organization_members").update({ role }).eq("id", memberId);
  if (error) throw error;
}

// Buat ANGGOTA (bukan Owner) keluar dari organisasi yang dia join - abis ini
// dia otomatis balik punya organisasi sendiri lagi (solo), bukan nyangkut kosong.
export async function leaveOrg() {
  const uid = await currentUserId();
  const { error } = await supabase.from("organization_members").delete().eq("user_id", uid);
  if (error) throw error;
  clearOrgCache();
  await getMyOrgId(); // langsung bikinin organisasi baru buat dia
}

// ---- PROFIL AKUN (avatar bulat pojok kanan atas) ----
// Validasi SEBELUM upload - biar user dapet pesan error yang jelas & gak
// buang-buang bandwidth upload file yang bakal ditolak. CATATAN: ini validasi
// sisi klien (bisa di-skip orang yang manggil API langsung), jadi proteksi
// SEBENERNYA harus di-set juga di level Storage bucket Supabase (Dashboard ->
// Storage -> bucket "avatars" -> Settings -> allowed MIME types & max file size).
const AVATAR_MAX_SIZE_MB = 5;
const AVATAR_ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

export async function uploadAvatar(file) {
  if (!file.type.startsWith("image/")) {
    throw new Error("Format file harus JPG, PNG, WEBP, atau GIF.");
  }
  file = await compressImage(file, { maxSide: 800 });
  if (!AVATAR_ALLOWED_TYPES.includes(file.type)) {
    throw new Error("Format file harus JPG, PNG, WEBP, atau GIF.");
  }
  if (file.size > AVATAR_MAX_SIZE_MB * 1024 * 1024) {
    throw new Error(`Ukuran file maksimal ${AVATAR_MAX_SIZE_MB}MB (file Anda ${(file.size / 1024 / 1024).toFixed(1)}MB).`);
  }
  const uid = await currentUserId();
  const ext = file.name.split(".").pop() || "jpg";
  const path = `${uid}/avatar-${Date.now()}.${ext}`;
  const { error } = await supabase.storage.from("avatars").upload(path, file, { upsert: true });
  if (error) throw error;
  const { data } = supabase.storage.from("avatars").getPublicUrl(path);
  return data.publicUrl;
}

export async function saveMyProfile({ avatar_url, job_title, name, whatsapp }) {
  const uid = await currentUserId();
  const patch = { user_id: uid, updated_at: new Date().toISOString() };
  if (avatar_url !== undefined) patch.avatar_url = avatar_url;
  if (job_title !== undefined) patch.job_title = job_title;
  if (name !== undefined) patch.community_display_name = name;
  if (whatsapp !== undefined) patch.whatsapp = whatsapp;
  const { error } = await supabase.from("settings").upsert(patch);
  if (error) throw error;
}

// Ganti nama organisasi (dipake sekali pas isi form daftar - "Nama
// Perusahaan" - biar gak nyangkut nama default "Organisasi Saya" terus).
export async function setOrgName(name) {
  const orgId = await getMyOrgId();
  const { error } = await supabase.from("organizations").update({ name }).eq("id", orgId);
  if (error) throw error;
}

// Nambahin/nge-update nama slot custom_field_1..10 punya org - dipake pas user
// klik "+ Custom..." di ManualColumnMapModal buat namain kolom Excel yang gak
// ada padanannya di field bawaan (misal "Production Lines"). MERGE ke label
// yang udah ada (bukan replace total), biar slot lain yang udah dinamain
// sebelumnya (dari import lain atau template industri) gak ke-reset.
export async function mergeCustomFieldLabels(newLabels) {
  const orgId = await getMyOrgId();
  const { data: orgRow, error: getErr } = await supabase.from("organizations").select("custom_field_labels").eq("id", orgId).single();
  if (getErr) throw getErr;
  const merged = { ...(orgRow?.custom_field_labels || {}), ...newLabels };
  const { error } = await supabase.from("organizations").update({ custom_field_labels: merged }).eq("id", orgId);
  if (error) throw error;
  return merged;
}

// ---- GENERATE LEADS (AI cari calon lead lewat web search) ----
export async function generateLeads({ keyword, province, targetRole, productSold, companyScale, targetType } = {}) {
  const { data, error } = await supabase.functions.invoke("generate-leads", { body: { keyword, province, targetRole, productSold, companyScale, targetType } });
  if (error) throw error;
  if (data?.error) throw new Error(data.error);
  return data;
}

// JOB TRACKING (16 Sep 2026) - dipake buat "kembalikan status pencarian yang
// masih jalan" kalau tab browser di-reload/di-discard pas nunggu generate
// (lihat catatan TIMEOUT FIX #2 & JOB TRACKING di generate-leads/index.ts).
// Cukup ambil job TERBARU per-org - kalau statusnya masih "running", frontend
// tau harus nunjukin loading & polling, BUKAN form kosong kayak sebelumnya.
export async function getActiveLeadGenJob() {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase
    .from("lead_gen_jobs")
    .select("*")
    .eq("org_id", orgId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// Progres pelengkapan kontak otomatis per batch generate (lihat
// enrich-generated-lead) - dipake frontend buat nunggu semua lead beres
// sebelum bilang "selesai".
export async function getEnrichProgress(runId) {
  const { data, error } = await supabase
    .from("generated_leads")
    .select("id, enrich_status, enrich_started_at")
    .eq("run_id", runId);
  if (error) throw error;
  return data || [];
}

export async function getGeneratedLeads() {
  // Ambil SEMUA riwayat (bukan cuma yang pending) - biar tetep keliatan
  // walau udah diimport, gak ilang dari daftar.
  // Urutan: batch generate TERBARU dulu (run_started_at desc), dan DI DALAM
  // tiap batch, urut score TERTINGGI ke terendah - jadi gak campur aduk
  // antar generate dan gak perlu di-sort manual lagi di frontend.
  const { data, error } = await supabase
    .from("generated_leads")
    .select("*")
    .order("run_started_at", { ascending: false, nullsFirst: false })
    .order("score", { ascending: false });
  if (error) throw error;
  return data || [];
}

// Kuota bulanan (6 Okt 2026): per pengguna, berlaku 1 bulan sejak pemakaian
// pertama (tabel quota_periods) - bukan lagi reset tiap tanggal 1. Angkanya
// dihitung server lewat my_quota_usage, sama persis dengan yang dipakai
// backend saat memotong kuota. resetAt null = periode belum dimulai.
async function getMyQuotaUsage(feature) {
  const { data, error } = await supabase.rpc("my_quota_usage", { p_feature: feature });
  if (error) throw error;
  return { used: data?.used || 0, resetAt: data?.reset_at || null };
}

const GEN_LEADS_QUOTA_MAX = 4;
// Token tambahan (add-on) 8 Okt 2026: dipakai SETELAH kuota bulanan habis, jadi pengguna masih
// boleh mencari kalau punya token. Saldo hanya token yang dibeli; kuota bulanan tetap tidak dilihat pengguna.
async function getMyAddonTokens(feature) {
  const { data, error } = await supabase.rpc("my_addon_tokens", { p_feature: feature });
  if (error) return { tokens: 0, nextExpiry: null }; // gagal baca saldo: anggap tidak ada, jangan blokir halaman
  return { tokens: Number(data?.tokens) || 0, nextExpiry: data?.next_expiry || null };
}
export async function getLeadGenCooldown() {
  const [{ used, resetAt }, addon, maxRes] = await Promise.all([getMyQuotaUsage("generate-leads"), getMyAddonTokens("generate-leads"), supabase.rpc("my_generate_leads_quota_max")]);
  // Batas efektif bisa lebih kecil dari 4 (mis. 2 pencarian untuk org tertentu sampai periode berakhir).
  const quotaMax = typeof maxRes?.data === "number" ? maxRes.data : GEN_LEADS_QUOTA_MAX;
  const quotaLeft = used < quotaMax;
  const canGenerate = quotaLeft || addon.tokens > 0;
  // Permintaan token yang masih menunggu admin (RLS: hanya milik sendiri).
  const { data: pend } = await supabase.from("addon_token_requests").select("tokens, created_at").eq("status", "pending").order("created_at", { ascending: false }).limit(1);
  return {
    canGenerate, usedThisMonth: used, quotaMax,
    nextAvailableAt: canGenerate ? null : resetAt, resetAt,
    addonTokens: addon.tokens, addonExpiry: addon.nextExpiry,
    pendingTokenRequest: pend?.[0] || null,
  };
}

// Minta token tambahan ke admin (tombol "Tambah pencarian" di tab Generate Leads).
export async function requestAddonTokens(tokens, note = "") {
  const { data, error } = await supabase.rpc("request_addon_tokens", { p_tokens: tokens, p_note: note });
  if (error) throw error;
  return data;
}

// Token add-on - hanya admin platform (Command Center).
export async function adminAddonTokens(action, payload = {}) {
  const { data, error } = await supabase.functions.invoke("admin-addon-tokens", { body: { action, ...payload } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal memproses token");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// assignedTo (opsional): anggota yang memegang lead ini (dipilih di tab Generate Leads).
// Kosong = otomatis jadi milik pengguna yang menambahkan.
export async function importGeneratedLead(genLead, defaultStageKey, assignedTo = null) {
  // BUG FIX (11 Sep 2026, ketauan pas audit): category & email yang udah
  // ditemuin AI (keliatan di kartu hasil generate) dulu KEBUANG pas import -
  // category di-hardcode "Lainnya" dan email gak diteruskan sama sekali.
  await upsertLead({
    name: genLead.name, category: genLead.category || "Lainnya", stage_key: defaultStageKey || "",
    key_person: genLead.key_person || "", key_person_title: genLead.key_person_title || "",
    website: genLead.website || "", phone: genLead.phone || "", email: genLead.email || "", city: genLead.city || "",
    product: genLead.product || "", source: "ai_generated", assigned_to: assignedTo || undefined,
  });
  const { error } = await supabase.from("generated_leads").update({ status: "imported" }).eq("id", genLead.id);
  if (error) throw error;
}

// ---- KIRIM EMAIL KE LEAD ----
export async function sendLeadEmail({ lead_id, to_email, to_name, subject, body, sender_name }) {
  const { data, error } = await supabase.functions.invoke("send-lead-email", { body: { lead_id, to_email, to_name, subject, body, sender_name } });
  if (error) {
    // supabase.functions.invoke() ngasih pesan generik doang kalau function-nya
    // return status non-2xx - alasan ASLI-nya (dari body JSON yang kita kirim)
    // ada di error.context (Response object), harus dibaca manual.
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) { /* biarin null, pake fallback di bawah */ }
    throw new Error(specificMsg || error.message || "Gagal kirim email");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// AI bikinin draft pesan follow-up personal berdasar histori lead - dipanggil
// ON-DEMAND doang (pas user klik tombol "Draft WhatsApp"/"Draft Email"), gak
// otomatis, jadi biaya AI cuma kejadi pas beneran dipake.
export async function draftFollowup(leadId, channel) {
  const { data, error } = await supabase.functions.invoke("draft-followup", { body: { lead_id: leadId, channel } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal membuat draft");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// AI baca SEMUA catatan progress/notulen 1 lead, nyimpulin klien butuh
// produk/layanan apa + kenapa + sinyal budget/urgency - dipanggil ON-DEMAND
// (tombol "Ringkasan Kebutuhan (AI)" di LeadModal), fitur khusus Enterprise.
export async function summarizeLeadNeeds(leadId) {
  const { data, error } = await supabase.functions.invoke("summarize-lead-needs", { body: { lead_id: leadId } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal membuat ringkasan kebutuhan");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// Ringkasan kebutuhan yang udah pernah di-generate buat 1 lead (kalau ada) -
// dipake buat langsung nampilin hasil lama pas LeadModal dibuka, tanpa perlu
// klik generate ulang tiap kali buka.
export async function getLeadNeedsSummary(leadId) {
  const { data, error } = await supabase.from("lead_needs_summaries").select("*").eq("lead_id", leadId).maybeSingle();
  if (error) throw error;
  return data;
}

// Katalog produk/layanan perusahaan (1 baris per org) - dipake AI Ringkasan
// Kebutuhan buat rekomendasiin produk yang cocok. Semua anggota org bisa
// baca, cuma owner/manager yang bisa ubah (RLS org_product_catalog).
export async function getProductCatalog() {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("org_product_catalog").select("company_profile, products").eq("org_id", orgId).maybeSingle();
  if (error) throw error;
  return data || { company_profile: "", products: [] };
}
// ---- BAGI DATA LINTAS ORG (17 Okt 2026): owner mengizinkan org terhubung (sister company) membaca datanya, read-only. ----
export async function getShareGrantTargets() {
  const { data, error } = await supabase.rpc("get_share_grant_targets");
  if (error) throw error;
  return data || [];
}
export async function setShareGrant(granteeOrgId, enabled) {
  const { error } = await supabase.from("share_grants").update({ enabled, updated_at: new Date().toISOString() }).eq("grantee_org_id", granteeOrgId);
  if (error) throw error;
}
// Izin masuk: org mana saja yang mengizinkan org saya melihat datanya (dipakai untuk menampilkan tombol di tab Team).
export async function getIncomingShareGrants() {
  const { data, error } = await supabase.rpc("get_incoming_share_grants");
  if (error) throw error;
  return data || [];
}
export async function getSharedOrgSnapshot(orgId) {
  const { data, error } = await supabase.rpc("get_shared_org_snapshot", { p_org: orgId });
  if (error) throw error;
  return data;
}

// ---- RENCANA TIM (16 Okt 2026): rencana kegiatan per tanggal, sesuai aturan RLS tabel rencana. ----
export async function listRencana(from, to) {
  const { data, error } = await supabase.from("rencana").select("*").gte("plan_date", from).lte("plan_date", to).order("plan_date").order("created_at");
  if (error) throw error;
  return data || [];
}
export async function addRencana({ userId, planDate, title, kind, targetValue }) {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("rencana").insert({
    org_id: orgId, user_id: userId, plan_date: planDate, title: (title || "").trim(), kind: kind || "lainnya", target_value: Number(targetValue) || 0,
  }).select().single();
  if (error) throw error;
  return data;
}
export async function setRencanaDone(id, done) {
  const { error } = await supabase.from("rencana").update({ done, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) throw error;
}
export async function deleteRencana(id) {
  const { error } = await supabase.from("rencana").delete().eq("id", id);
  if (error) throw error;
}

export async function saveProductCatalog(companyProfile, products) {
  const orgId = await getMyOrgId();
  const uid = await currentUserId();
  const { error } = await supabase.from("org_product_catalog").upsert(
    { org_id: orgId, company_profile: companyProfile, products, updated_by: uid, updated_at: new Date().toISOString() },
    { onConflict: "org_id" }
  );
  if (error) throw error;
}

// ---- HAPUS AKUN SENDIRI - self-service dari tab Pengaturan (sebelumnya gak
// ada fitur ini sama sekali, satu-satunya cara hapus akun minta admin
// jalanin SQL manual). Perilaku beda tergantung role - lihat komentar di
// edge function delete-my-account: owner = seluruh organisasi ikut kehapus
// (ditolak kalau masih ada anggota lain), role lain = cukup keluar dari tim. ----
export async function deleteMyAccount() {
  const { data, error } = await supabase.functions.invoke("delete-my-account");
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal hapus akun");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// ---- DASHBOARD ADMIN - status "karyawan AI" (health-check, daily-digest,
// bot Telegram, dst) buat SELURUH platform. Cuma bisa dipanggil sama admin
// (dicek server-side di Edge Function-nya, bukan cuma disembunyiin di UI). ----
// Invoice langganan Nexto (admin, 2 Okt 2026) - lewat edge function
// admin-invoices (cek ADMIN_EMAIL di server). action: list | create | set_status.
// Email outreach (13 Okt 2026) - hanya admin platform (Command Center, kartu EMAIL OUTREACH).
export async function adminOutreach(action, payload = {}) {
  const { data, error } = await supabase.functions.invoke("send-outreach", { body: { action, ...payload } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal memproses email outreach");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// Saklar fitur per organisasi (8 Okt 2026) - hanya admin platform (Command Center).
export async function adminOrgFeatures(action, payload = {}) {
  const { data, error } = await supabase.functions.invoke("admin-org-features", { body: { action, ...payload } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal memproses saklar fitur");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

export async function adminInvoices(action, payload = {}) {
  const { data, error } = await supabase.functions.invoke("admin-invoices", { body: { action, ...payload } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal memproses invoice");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

export async function adminCashflow(action, payload = {}) {
  const { data, error } = await supabase.functions.invoke("admin-cashflow", { body: { action, ...payload } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal memuat arus kas");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

export async function getAdminStatus() {
  const { data, error } = await supabase.functions.invoke("admin-status");
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal ambil status admin");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

export async function callAdminTrigger(target) {
  const { data, error } = await supabase.functions.invoke("admin-trigger", { body: { target } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal manggil function");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// Kirim 1 pesan ke widget chat publik landing page (karyawan AI SASA -
// Customer Support). Dipanggil TANPA login (visitor anonim) - beda dari
// fungsi lain di file ini yang butuh sesi user, makanya invoke-nya polos
// tanpa perlu Authorization header khusus (customer-chat verify_jwt: false).
export async function sendSupportChatMessage(sessionId, message) {
  const { data, error } = await supabase.functions.invoke("customer-chat", { body: { sessionId, message } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal kirim pesan");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// Tandain 1 sinyal ATOM buat ditindaklanjuti - CUMA nyatet + notif Telegram,
// BUKAN eksekusi perbaikan otomatis (lihat komentar di edge function-nya).
export async function flagHealthIssue(check_key, label, detail) {
  const { data, error } = await supabase.functions.invoke("flag-health-issue", { body: { check_key, label, detail } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal menandai sinyal");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// ---- OUTCOME MEMORY - dicatet pas lead ditutup Menang/Kalah, dipake AI
// Advisor besok-besok buat belajar pola "apa yang biasanya berhasil/gagal"
// di bisnis org ini (nutup loop Context->Decision->Action->Memory->Decision). ----
export async function saveOutcome(leadId, { result, reason_category, reason, ai_generated }) {
  const outcome = { result, reason_category: reason_category || "", reason: reason || "", ai_generated: !!ai_generated, recorded_at: new Date().toISOString() };
  const { error } = await supabase.from("leads").update({ outcome }).eq("id", leadId);
  if (error) throw error;
  return outcome;
}

// Repeat order: outcome lama dihapus saat lead dibuka lagi dari Menang. Riwayat deal tetap ada di deal_transactions.
export async function clearOutcome(leadId) {
  const { error } = await supabase.from("leads").update({ outcome: null }).eq("id", leadId);
  if (error) throw error;
}

// AI nebak alasan menang/kalah dari progress notes - on-demand, cuma jalan
// pas user klik tombolnya (biar males isi manual bisa tetep kecatet).
export async function guessOutcomeReason(leadId, result) {
  const { data, error } = await supabase.functions.invoke("guess-outcome-reason", { body: { lead_id: leadId, result } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal menebak alasan");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// "Poin Diskusi" - pas rep atur visit/meeting, AI baca histori progress
// notes lead itu terus nyaranin 3-5 poin yang perlu didiskusikan pas
// ketemu (lihat AddVisitModal di VisitFollowup.jsx).
export async function suggestVisitPoints(leadId) {
  const { data, error } = await supabase.functions.invoke("suggest-visit-points", { body: { lead_id: leadId } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal menyiapkan poin diskusi");
  }
  if (data?.error) throw new Error(data.error);
  return data.points;
}

// ---- STAGES ----
// Link progres untuk klien (31 Okt 2026): token dibuat otomatis saat lead masuk Proyek Deal.
export async function getLeadTrackingLink(leadId) {
  const { data, error } = await supabase.rpc("get_lead_tracking_token", { p_lead_id: leadId });
  if (error) throw error;
  return data ? "https://indoupvcjourney.live/track/" + data : null;
}

export async function getStages() {
  const { data, error } = await supabase.from("stages").select("*").order("position");
  if (error) throw error;
  return data;
}
// Satu transaksi di database (RPC save_org_stages): hapus dan tulis ulang tahap tidak bisa setengah jalan,
// dan hanya owner yang lolos pemeriksaan di sana.
export async function saveStages(stages) {
  const orgId = await getMyOrgId();
  const payload = stages.map((s) => ({ key: s.key, label: s.label, hex: s.hex, type: s.type }));
  const { error } = await supabase.rpc("save_org_stages", { p_org_id: orgId, p_stages: payload });
  if (error) throw error;
}

// ---- ONBOARDING AKUN BARU ----
// Dipanggil otomatis pas akun baru pertama kali login & belum punya pipeline
// sama sekali - biar gak "kosong melompong" abis daftar sendiri.
// Pipeline yang di-seed ngikutin template industri yang udah dipilih org
// (org.industry, diisi lewat IndustryPicker) - fallback ke PVC/Kimia kalau
// entah kenapa belum ada (org lama sebelum fitur ini ada).
export async function initDefaultStages() {
  const { data: existing } = await supabase.from("stages").select("id").limit(1);
  if (existing && existing.length > 0) return; // udah ada isinya, jangan ditimpa
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  const org = await getMyOrg().catch(() => null);
  const tpl = getIndustryTemplate(org?.industry);
  const payload = tpl.stages.map((s, i) => ({ user_id: uid, org_id: orgId, key: s.key, label: s.label, hex: s.hex, type: s.type, position: i }));
  const { error } = await supabase.from("stages").insert(payload);
  if (error) throw error;
}

// ---- SETTINGS ----
export async function getSettings() {
  const { data } = await supabase.from("settings").select("*").maybeSingle();
  return data || {};
}

// Tur fitur interaktif (18 Sep 2026, permintaan Nando) - onboarding_level_seen
// nyimpen LEVEL PLAN TERTINGGI yang tur-nya udah pernah ditonton (bukan
// sekadar boolean) - jadi kalau user upgrade plan nanti, App.jsx bisa
// mbandingin level baru vs ini buat mutusin perlu nongolin tur SUSULAN
// khusus tab yang baru kebuka doang, bukan ngulang tur dari awal. null =
// belum pernah liat tur sama sekali (akun baru).
export async function markOnboardingLevelSeen(level) {
  const uid = await currentUserId();
  const { error } = await supabase.from("settings").upsert({ user_id: uid, onboarding_level_seen: level, updated_at: new Date().toISOString() });
  if (error) throw error;
}

// ---- LEADS ----
// BUG FIX (9 Sep 2026): sebelumnya .range(0, 9999) - kalau org-nya kelak
// punya lebih dari 10rb lead, sisanya kepotong DIAM-DIAM (bukan error, cuma
// gak keambil) - bug korupsi data yang gak ketauan sampe ada yang nanya "kok
// lead gua ilang". Sekarang loop ambil per 1000 baris sampe abis, gak ada
// batas atas lagi.
export async function getLeads() {
  const PAGE_SIZE = 1000;
  let allRows = [];
  let from = 0;
  while (true) {
    const { data, error } = await supabase
      .from("leads")
      .select("*, progress_notes(id, note_date, text)")
      .is("deleted_at", null)
      .order("last_contact", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    allRows = allRows.concat(data || []);
    if (!data || data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return allRows.map((l) => ({
    ...l,
    progressLog: (l.progress_notes || [])
      .sort((a, b) => (a.note_date < b.note_date ? 1 : -1))
      .map((p) => ({ id: p.id, date: p.note_date, text: p.text })),
  }));
}

// Nama lead selalu disimpan HURUF BESAR (8 Okt 2026, perilaku umum untuk semua organisasi).
const upperName = (name) => (typeof name === "string" ? name.toUpperCase() : name);

// Batas wajar nilai deal (sama dengan batas di database): 0 sampai 10 miliar.
const BATAS_NILAI_DEAL = 10000000000;
function cekNilaiDeal(v) {
  const n = Number(v) || 0;
  if (n < 0 || n > BATAS_NILAI_DEAL) throw new Error("Nilai deal harus antara Rp 0 dan Rp 10 miliar. Periksa kembali nilainya.");
}

export async function upsertLead(lead) {
  cekNilaiDeal(lead?.deal_value);
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  const row = {
    user_id: uid, org_id: orgId,
    // assigned_to = "pemilik" lead ini buat keperluan role-based visibility.
    // Lead baru: default ke diri sendiri. Lead yang udah ada: dipertahanin
    // apa adanya (gak ke-reset ke siapa aja yang lagi ngedit).
    assigned_to: lead.assigned_to || uid,
    name: upperName(lead.name), category: lead.category, stage_key: lead.stage_key,
    company_type: lead.company_type || "", email: limitMulti(lead.email), phone: sanitizePhone(limitMulti(lead.phone)),
    ...normalizePeopleForSave(lead.key_person, lead.key_person_title),
    product: lead.product || "", city: lead.city || "", province: lead.province || "",
    // Grup / induk perusahaan (7 Okt 2026): cabang-cabang satu perusahaan berbagi nama ini.
    parent_company: (lead.parent_company || "").trim(),
    // Holding / Group (8 Okt 2026): tingkat di atas perusahaan induk.
    group_holding: (lead.group_holding || "").trim(),
    website: lead.website || "", sales_owner: lead.sales_owner || "", background: lead.background || "",
    chemical: lead.chemical || "", priority: lead.priority || "", next_action: lead.next_action || "",
    // Tanggal terstruktur "diminta nunggu sampai" - beda dari next_action (teks
    // bebas). Dipake reminder/AI Advisor buat DIEM dulu sampai tanggal ini lewat,
    // biar gak nge-nudge lead yang customernya udah eksplisit minta waktu.
    wait_until: lead.wait_until || null,
    tonnage_unit: lead.tonnage_unit || "ton",
    // 10 slot field bebas - namanya ditentuin per industri (lihat customFieldLabels
    // di industryTemplates.js), kolom fisiknya generic biar gak perlu migrasi tiap
    // ada industri baru.
    ...Object.fromEntries(CUSTOM_FIELD_KEYS.map((k) => [k, lead[k] || ""])),
    visit_date: lead.visit_date || null, visit_meet: lead.visit_meet || "", visit_agenda: lead.visit_agenda || "",
    // Jenis visit (7 Okt 2026): offline (tatap muka, bawaan) atau online.
    visit_mode: lead.visit_mode === "online" ? "online" : "offline",
    deal_date: lead.deal_date || null, deal_value: lead.deal_value || 0, tonnage: lead.tonnage || 0,
    // No. SPH dan total diskon (15 Okt 2026): diisi saat pindah ke Proyek Deal atau di LeadModal.
    // Diskon dalam Rupiah (nominal langsung). discount_pct tidak dipakai lagi dan dikosongkan.
    sph_number: (lead.sph_number || "").trim(),
    discount_pct: null,
    discount_total: Number(lead.discount_total) || 0,
    last_contact: lead.last_contact || null, verified: !!lead.verified, source: lead.source || "manual",
    // Pipeline faktur (MAP): tanggal masuk tahap Deal dan nomor faktur.
    ...(lead.deal_stage_date !== undefined ? { deal_stage_date: lead.deal_stage_date || null } : {}),
    ...(lead.invoice_number !== undefined ? { invoice_number: (lead.invoice_number || "").trim() || null } : {}),
    // Tipe payment: diisi di pop-up pindah ke tahap Faktur, hanya ikut disimpan kalau dikirim.
    ...(lead.payment_type !== undefined ? { payment_type: lead.payment_type || null } : {}),
    // Checklist proyek deal (3 Nov 2026): hanya ikut disimpan kalau field-nya ada di form.
    ...(lead.proyek_checklist !== undefined ? { proyek_checklist: lead.proyek_checklist || {} } : {}),
    // Detil proyek dan memo (31 Okt 2026): diisi di pop-up Proyek Deal (BSB).
    ...(lead.detail_proyek !== undefined ? { detail_proyek: (lead.detail_proyek || "").trim() || null } : {}),
    ...(lead.memo !== undefined ? { memo: lead.memo || null } : {}),
  };
  let saved;
  if (lead.id) {
    const { data, error } = await supabase.from("leads").update(row).eq("id", lead.id).select().single();
    if (error) throw error; saved = data;
  } else {
    const { data, error } = await supabase.from("leads").insert(row).select().single();
    if (error) throw error; saved = data;
  }

  // Auto-sync ke Google Calendar - dulu HARUS diinget manual buat buka
  // Pengaturan terus klik "Sync" tiap kali ada jadwal visit/next action baru
  // atau berubah (gampang kelupaan - persis kejadian yang bikin ATOM salah
  // nuduh "sinkronisasi gagal diam-diam" padahal emang belum pernah di-sync
  // manual). Sekarang otomatis fire-and-forget tiap upsertLead yang nyentuh
  // visit_date/next_action - gagal (belum connect Calendar, bukan Professional+,
  // dst) DIABAIKAN diem-diem, fail-open, gak boleh bikin simpen lead-nya gagal
  // cuma gara-gara sync Calendar-nya bermasalah.
  if (row.visit_date || row.next_action || row.wait_until) {
    bulkSyncCalendar().catch(() => {});
  }

  return saved;
}

// BUG FIX (30 Sep 2026, audit Enterprise): trigger
// protect_leads_softdelete_enterprise diam-diam MEMBATALKAN soft delete dari
// sales_rep org Enterprise (harus lewat approval owner/manager). Dulu
// pemanggil gak tau - UI bilang sukses padahal lead gak kehapus. Sekarang
// dicek hasilnya dan dilempar error yang jelas.
export async function deleteLead(id) {
  const { data, error } = await supabase
    .from("leads")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id)
    .select("id, deleted_at");
  if (error) throw error;
  if (!data?.length || !data[0].deleted_at) {
    throw new Error("Lead tidak dapat dihapus langsung. Penghapusan lead memerlukan persetujuan owner/manager.");
  }
}

// Hapus semua lead organisasi (khusus owner/manager) ke Recycle Bin. Balikan: jumlah lead yang dipindahkan.
// assigneeId (opsional): hanya lead yang dipegang anggota itu; tanpa itu = semua lead organisasi.
export async function deleteAllLeads(confirmWord, assigneeId = null) {
  const { data, error } = await supabase.rpc("soft_delete_all_leads", { p_confirm: confirmWord, p_assignee: assigneeId });
  if (error) throw error;
  return Number(data) || 0;
}

export async function getDeletedLeads() {
  const { data, error } = await supabase
    .from("leads")
    .select("*")
    .not("deleted_at", "is", null)
    .order("deleted_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function restoreLead(id) {
  const { error } = await supabase.from("leads").update({ deleted_at: null }).eq("id", id);
  if (error) throw error;
}

export async function permanentlyDeleteLead(id) {
  const { error } = await supabase.from("leads").delete().eq("id", id);
  if (error) throw error;
}

export async function updateLeadNextAction(id, next_action) {
  const { error } = await supabase.from("leads").update({ next_action }).eq("id", id);
  if (error) throw error;
}

// Batalin jadwal visit - HAPUS BENERAN event-nya dari Google Calendar dulu
// (edge function cancel-visit), baru kosongin field visit_date/visit_agenda/
// visit_meet. JANGAN kosongin field-nya langsung dari client (update biasa) -
// itu bikin event lama nyangkut selamanya di Calendar user (bug yang
// ditemuin 22 Sep 2026, lihat komentar panjang di cancel-visit/index.ts).
export async function cancelVisit(leadId) {
  const { data, error } = await supabase.functions.invoke("cancel-visit", { body: { lead_id: leadId } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal membatalkan visit");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

// Reassign lead ke anggota tim lain - dipake owner/manager di tab Leads buat
// mindahin lead yang keupload sales_rep A ke sales_rep B, karena RLS
// (leads_role_access) bikin sales_rep cuma bisa liat lead yang assigned_to
// dirinya sendiri.
// Ubah beberapa lead sekaligus (2 Okt 2026) - dipakai aksi massal di panel
// "Lead terbengkalai" (pindahkan, jeda sampai tanggal, tandai lost).
// RLS leads tetap berlaku: owner/manager boleh, sales hanya lead miliknya.
export async function updateLeadsBulk(ids, patch) {
  if (!ids?.length) return;
  const { error } = await supabase.from("leads").update(patch).in("id", ids);
  if (error) throw error;
}

export async function updateLeadAssignee(id, assigned_to) {
  const { error } = await supabase.from("leads").update({ assigned_to }).eq("id", id);
  if (error) throw error;
}

// ---- LOKASI GPS & CHECK-IN ----
export async function saveLeadLocation(id, latitude, longitude, accuracy_m = null) {
  const { error } = await supabase.from("leads").update({ latitude, longitude, location_accuracy_m: accuracy_m }).eq("id", id);
  if (error) throw error;
}

// Ubah lat/lng jadi alamat yang bisa dibaca manusia (pakai Nominatim OSM,
// gratis tanpa API key) - biar popup konfirmasi lokasi nunjukin alamat
// asli, bukan cuma teks generik "GPS Anda saat ini". Susun manual dari
// addressdetails (bukan pake display_name mentah) biar nama jalan/gang
// ditaro paling depan kalo datanya ada di OSM - kalo OSM emang belum
// punya data jalan/gang buat titik itu (umum di area yang belum lengkap
// dipetain), gak ada API gratis manapun yang bisa "ngarang" nama jalannya,
// jadi fallback ke bagian paling detail yang tersedia (dusun/RT-RW/desa).
// Fail-open: kalau gagal (network/rate-limit), balikin null biar caller
// fallback ke koordinat mentah.
async function reverseGeocodeOnce(lat, lng) {
  const res = await fetch(
    `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`,
    { headers: { Accept: "application/json" } }
  );
  if (!res.ok) return null;
  const data = await res.json();
  const a = data?.address;
  if (!a) return data?.display_name || null;
  const jalan = [a.road, a.house_number].filter(Boolean).join(" No. ");
  const parts = [
    jalan,
    a.hamlet, // dusun/gang kecil, kalo ke-mapping di OSM
    a.neighbourhood || a.suburb,
    a.village || a.town,
    a.city_district,
    a.city || a.county,
  ].filter(Boolean);
  // Buang duplikat berurutan (misal suburb & village kebetulan sama nama)
  const dedup = parts.filter((p, i) => p !== parts[i - 1]);
  return dedup.length ? dedup.join(", ") : data?.display_name || null;
}

// Utamain Google Maps Geocoding (lewat edge function - API key gak pernah
// nyampur ke browser) buat alamat yang jauh lebih detail/lengkap (sampe
// nama jalan) dibanding Nominatim/OSM gratis, yang di banyak area
// pinggiran Indonesia cuma punya data sampe level kelurahan/kota. Kalau
// Google API key belum dikonfigurasi ATAU gagal, fallback ke Nominatim
// (dicoba 2x - kadang timeout/rate-limit sesaat) sebelum nyerah ke null.
export async function reverseGeocode(lat, lng) {
  try {
    const { data, error } = await supabase.functions.invoke("reverse-geocode", { body: { lat, lng } });
    if (!error && data?.address) return data.address;
  } catch (_) { /* fallback di bawah */ }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const address = await reverseGeocodeOnce(lat, lng);
      if (address) return address;
    } catch (_) { /* coba lagi */ }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
  }
  return null;
}

export async function uploadCheckinPhoto(file) {
  // Foto check-in dikompres (sisi terpanjang 1600 px) - foto kamera HP bisa
  // 5-10 MB, lambat diunggah di lapangan & bisa melewati batas bucket 8 MB.
  file = await compressImage(file, { maxSide: 1600 });
  const uid = await currentUserId();
  const ext = file.name.split(".").pop() || "jpg";
  const path = `${uid}/${Date.now()}.${ext}`;
  const { error } = await supabase.storage.from("checkin-photos").upload(path, file);
  if (error) throw error;
  // Bucket privat: yang disimpan adalah path. Tampilan memakai getCheckinPhotoUrl (link sementara).
  return path;
}

// Foto check-in disimpan di bucket privat. Yang tersimpan di database bisa URL lama (publik) atau path baru;
// helper ini mengubahnya jadi link sementara (1 jam) supaya foto tetap bisa ditampilkan.
export function checkinPhotoPath(value) {
  if (!value) return null;
  const marker = "/checkin-photos/";
  const i = String(value).indexOf(marker);
  if (i === -1) return String(value).replace(/^\/+/, "");
  return String(value).slice(i + marker.length).split("?")[0];
}

export async function getCheckinPhotoUrl(value) {
  const path = checkinPhotoPath(value);
  if (!path) return null;
  const { data, error } = await supabase.storage.from("checkin-photos").createSignedUrl(path, 3600);
  if (error) return null;
  return data?.signedUrl || null;
}

// AI ngecek foto check-in beneran ada orangnya (selfie), bukan foto struk/
// random dari galeri - dulu siapapun bisa "check-in terverifikasi" cuma
// dengan upload foto apapun, gak ada yang beneran dicek isinya.
export async function verifySelfiePhoto(photo_url) {
  const { data, error } = await supabase.functions.invoke("verify-selfie-photo", { body: { photo_url } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal verifikasi foto");
  }
  if (data?.error) throw new Error(data.error);
  return data; // { isSelfie, reason }
}

// Kuota check-in GPS - 20x/bulan PER USER (bukan per org), soalnya check-in
// itu tindakan personal tiap sales rep ngunjungin customer, bukan hal yang
// masuk akal dibagi rata se-org. Periodenya 1 bulan sejak check-in pertama
// (trigger visit_checkins_claim_quota memulai periode). Dicek di DUA tempat:
// checkIn() (nolak insert kalo udah abis) dan getCheckinCooldown() (buat UI
// nampilin sisa kuota SEBELUM user buka kamera, biar gak buang-buang usaha
// foto duluan).
const CHECKIN_QUOTA_DEFAULT = 20;
// Batas per pengguna bisa dinaikkan lewat tabel quota_overrides (RPC my_quota_max).
// Kalau RPC gagal, pakai default supaya UI tetap jalan.
async function getCheckinQuotaMax() {
  try {
    const { data, error } = await supabase.rpc("my_quota_max", { p_feature: "checkin", p_default: CHECKIN_QUOTA_DEFAULT });
    if (error || typeof data !== "number") return CHECKIN_QUOTA_DEFAULT;
    return data;
  } catch (_) {
    return CHECKIN_QUOTA_DEFAULT;
  }
}
export const formatQuotaDate = (iso) => new Date(iso).toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" });
export async function getCheckinCooldown() {
  const [{ used, resetAt }, quotaMax] = await Promise.all([getMyQuotaUsage("checkin"), getCheckinQuotaMax()]);
  const canCheckIn = used < quotaMax;
  return { canCheckIn, usedThisMonth: used, quotaMax, nextAvailableAt: canCheckIn ? null : resetAt, resetAt };
}

export async function checkIn({ lead_id, lead_name, latitude, longitude, distance_meters, photo_url, accuracy_m = null }) {
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  const [{ used, resetAt }, quotaMax] = await Promise.all([getMyQuotaUsage("checkin"), getCheckinQuotaMax()]);
  if (used >= quotaMax) {
    throw new Error(`Kuota check-in GPS Anda (${quotaMax}x per bulan) sudah habis. ${resetAt ? `Kuota terisi kembali pada ${formatQuotaDate(resetAt)}.` : ""}`.trim());
  }
  const { data, error } = await supabase
    .from("visit_checkins")
    .insert({ user_id: uid, org_id: orgId, lead_id, lead_name, latitude, longitude, distance_meters, photo_url: photo_url || null, accuracy_m })
    .select()
    .single();
  if (error) throw error;
  // Check-in juga otomatis nyatet progress + update last_contact, biar konsisten
  // sama alur progress note yang udah ada.
  //
  // BUG FIX (audit 16 Sep 2026): sebelumnya tanggal dicatet pake
  // new Date().toISOString().slice(0,10) - itu tanggal UTC, bukan WIB. Buat
  // check-in yang kejadian jam 00:00-06:59 WIB, tanggalnya kecatet MUNDUR
  // 1 hari (masih dianggap "kemarin" versi UTC). todayISO() dari helpers.js
  // beneran pake tanggal lokal. Update last_contact juga sebelumnya gak
  // dicek error-nya - kalau gagal, check-in tetep dianggap sukses padahal
  // last_contact-nya (dasar perhitungan "X hari sejak kontak" & pembersihan
  // data 90+ hari) gak ke-update.
  const today = todayISO();
  const jarak = distance_meters != null ? `${Math.round(distance_meters)}m dari titik lokasi` : "";
  await supabase.from("progress_notes").insert({
    user_id: uid, org_id: orgId, lead_id, note_date: today,
    text: `Check-in GPS terverifikasi${jarak ? " (" + jarak + ")" : ""}${photo_url ? " + foto bukti" : ""}.`,
  });
  const { error: lastContactErr } = await supabase.from("leads").update({ last_contact: today }).eq("id", lead_id);
  if (lastContactErr) console.error("Check-in tersimpan, tapi gagal update last_contact:", lastContactErr);

  // Notif in-app ke owner/manager - FIRE AND FORGET. Ini fitur tambahan
  // (bukan inti check-in), jadi kalau gagal (network dst) JANGAN sampai
  // bikin check-in si sales rep keliatan error - .catch aja, gak di-await
  // dan gak throw ke pemanggil.
  supabase.functions.invoke("notify-checkin", { body: { checkin_id: data.id } }).catch((e) => {
    console.error("notify-checkin gagal (fail-open):", e);
  });

  return data;
}

// BUG FIX (16 Sep 2026, ketauan pas audit): sebelumnya pake
// `new Date().toISOString().slice(0,10)` (tanggal UTC) buat batas
// "hari ini", terus boundary jam-nya (`T00:00:00`/`T23:59:59.999`) dikirim
// TANPA offset - PostgREST/Postgres nganggep string tanpa offset itu UTC,
// bukan WIB. Efeknya check-in yang dilakuin jam 00:00-06:59 WIB (masih UTC
// hari SEBELUMNYA) ketinggalan gak kehitung "hari ini" sampe jam 7 pagi WIB.
// Sekarang tanggalnya pake todayISO() (WIB/lokal) dan boundary-nya eksplisit
// dikasih offset +07:00 biar gak salah tafsir jadi UTC.
export async function getTodayCheckedInLeadIds() {
  const today = todayISO();
  const { data, error } = await supabase
    .from("visit_checkins")
    .select("lead_id")
    .gte("checked_in_at", `${today}T00:00:00+07:00`)
    .lt("checked_in_at", `${today}T23:59:59.999+07:00`);
  if (error) throw error;
  return (data || []).map((r) => r.lead_id);
}

// Dulu cuma nunjukkin lead_name + waktu - buat tim isinya lebih dari 1 orang
// (owner/manager review kunjungan tim), penting keliatan SIAPA yang check-in,
// gak cuma di lead mana. Narik nama tampilan tiap rep dari settings, sama pola
// kayak getOrgMembers().
export async function getCheckins(monthFilter) {
  let q = supabase.from("visit_checkins").select("*").order("checked_in_at", { ascending: false });
  if (monthFilter) {
    const start = `${monthFilter}-01`;
    const [y, m] = monthFilter.split("-").map(Number);
    const endDate = new Date(y, m, 1).toISOString().slice(0, 10);
    q = q.gte("checked_in_at", start).lt("checked_in_at", endDate);
  }
  const { data, error } = await q;
  if (error) throw error;
  const rows = data || [];
  if (rows.length === 0) return rows;
  const userIds = [...new Set(rows.map((r) => r.user_id))];
  const { data: settingsRows } = await supabase.from("settings").select("user_id, community_display_name").in("user_id", userIds);
  const nameByUid = {};
  for (const s of settingsRows || []) nameByUid[s.user_id] = s.community_display_name;
  return rows.map((r) => ({ ...r, rep_name: nameByUid[r.user_id] || null }));
}

// ---- NOTIFIKASI IN-APP (bell) ----
// Baris-barisnya diinsert dari edge function pake service role (liat
// notify-checkin) - RLS di sini cuma izinin select/update MILIK SENDIRI.
export async function getMyNotifications(limit = 30) {
  const { data, error } = await supabase
    .from("notifications")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return data || [];
}
export async function getUnreadNotificationCount() {
  const { count, error } = await supabase
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .is("read_at", null);
  if (error) throw error;
  return count || 0;
}
export async function markNotificationRead(id) {
  const { error } = await supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("id", id).is("read_at", null);
  if (error) throw error;
}
export async function markAllNotificationsRead() {
  const { error } = await supabase.from("notifications").update({ read_at: new Date().toISOString() }).is("read_at", null);
  if (error) throw error;
}

// ---- PROGRESS ----
export async function addProgress(lead_id, text) {
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  // BUG FIX (audit 16 Sep 2026): sama kayak checkIn() - date UTC diganti
  // todayISO() (lokal), dan update last_contact sekarang dicek error-nya.
  const date = todayISO();
  const { data, error } = await supabase.from("progress_notes").insert({ user_id: uid, org_id: orgId, lead_id, note_date: date, text }).select().single();
  if (error) throw error;
  const { error: lastContactErr } = await supabase.from("leads").update({ last_contact: date }).eq("id", lead_id);
  if (lastContactErr) console.error("Progress note tersimpan, tapi gagal update last_contact:", lastContactErr);
  return { id: data.id, date, text };
}
export async function deleteProgress(id) {
  // BUG FIX (audit 16 Sep 2026): sebelumnya error di sini dibuang diam-diam -
  // caller (ProgressPopup.jsx, LeadModal.jsx) langsung nge-hapus note-nya
  // dari tampilan tanpa nunggu ini beneran sukses, jadi kalau delete-nya
  // gagal (RLS, dst), note keliatan kehapus padahal masih ada di database -
  // muncul lagi begitu halaman di-reload, bikin bingung.
  const { error } = await supabase.from("progress_notes").delete().eq("id", id);
  if (error) throw error;
}
export async function updateProgress(id, text) {
  const { error } = await supabase.from("progress_notes").update({ text }).eq("id", id);
  if (error) throw error;
}

// ---- REKAM MEETING ----
// Format rekaman mengikuti browser (2 Okt 2026): Chrome/Android = WebM,
// Safari/iPhone = MP4. Ekstensi path & content type disamakan dengan isi
// file - edge function memberi nama file ke Whisper dari ekstensi ini.
// Rekaman kosong (mikrofon tidak menangkap apa pun) ditolak sebelum diunggah.
function audioUploadMeta(blob) {
  if (!blob || blob.size < 1024) throw new Error("Rekaman kosong - mikrofon tidak menangkap suara. Periksa izin mikrofon, lalu coba lagi.");
  const t = (blob.type || "").toLowerCase();
  const ext = /mp4|m4a|aac/.test(t) ? "m4a" : t.includes("ogg") ? "ogg" : t.includes("wav") ? "wav" : t.includes("mpeg") ? "mp3" : "webm";
  const contentType = { m4a: "audio/mp4", ogg: "audio/ogg", wav: "audio/wav", mp3: "audio/mpeg", webm: "audio/webm" }[ext];
  return { ext, contentType };
}

// Pesan error asli dari edge function (bukan "non-2xx status code").
async function invokeWithMessage(name, body, fallback) {
  const { data, error } = await supabase.functions.invoke(name, { body });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || fallback);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

export async function uploadMeetingAudio(leadId, blob) {
  const { ext, contentType } = audioUploadMeta(blob);
  const uid = await currentUserId();
  const path = `${uid}/${leadId}-${Date.now()}.${ext}`;
  const { error } = await supabase.storage.from("meeting-audio").upload(path, blob, { contentType });
  if (error) throw error;
  return path;
}

export async function transcribeMeeting(storagePath, leadName) {
  return invokeWithMessage("transcribe-meeting", { storagePath, leadName }, "Gagal memproses rekaman meeting"); // { transcript, notes }
}

// ---- GENERATE LEAD DARI LINK (25 Sep 2026, permintaan Nando) - paste link
// website/Instagram/Google Maps calon customer, AI baca isinya & extract jadi
// draft lead. Sama seperti fitur AI lain, ini CUMA ngembaliin draft-nya buat
// direview - belum nulis ke DB, itu tetep lewat upsertLead biasa pas user
// klik Simpan di LeadModal.
export async function leadFromUrl(url) {
  const { data, error } = await supabase.functions.invoke("lead-from-url", { body: { url } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal generate lead dari link");
  }
  if (data?.error) throw new Error(data.error);
  return data; // { name, key_person, key_person_title, phone, email, website, city, category, product, source_note }
}

// ---- CATAT CEPAT (voice command dari tombol mengambang/auto-popup home
// screen, 21-22 Sep 2026) - pengganti Bot Telegram: gak perlu pilih lead
// dulu, AI yang nebak dari isi omongan DAN nentuin aksinya (update lead,
// tutup menang/kalah, lead baru, hapus, kirim email) - lihat edge function
// quick-progress-note buat detail lengkap. Reuse bucket storage
// "meeting-audio" yang sama (convention path {user_id}/... udah dicek
// ownership-nya di edge function transcribe-meeting, dipake ulang persis).
export async function uploadQuickVoiceNote(blob) {
  const { ext, contentType } = audioUploadMeta(blob);
  const uid = await currentUserId();
  const path = `${uid}/quicknote-${Date.now()}.${ext}`;
  const { error } = await supabase.storage.from("meeting-audio").upload(path, blob, { contentType });
  if (error) throw error;
  return path;
}

export async function transcribeQuickVoiceNote(storagePath) {
  return invokeWithMessage("quick-progress-note", { storagePath }, "Gagal memproses catatan suara"); // { transcript, action, progress_note, lead_id, lead_name, confidence, updates, cancel_visit, result, new_lead, quota }
}

// Mode teks NEX Pro (9 Okt 2026): catatan ditempel pengguna dikirim langsung ke Claude, tanpa upload dan Whisper.
export async function classifyQuickText(text) {
  return invokeWithMessage("quick-progress-note", { text }, "Gagal memproses catatan teks");
}
// Sisa kuota NEX Pro bulan ini: { used, max, reset_at } (tidak memotong kuota).
export async function getQuickVoiceQuota() {
  return invokeWithMessage("quick-progress-note", { checkQuotaOnly: true }, "Gagal membaca kuota NEX Pro");
}

// Riwayat perpindahan tahap lead pada rentang tanggal (WIB); hanya owner dan manager yang boleh membaca.
// Daftar kunjungan (check-in) dalam periode WIB, untuk rincian angka Kunjungan di tab Team.
export async function listVisitCheckins(fromISO, toISO) {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("visit_checkins").select("user_id, lead_id, lead_name, checked_in_at")
    .eq("org_id", orgId).gte("checked_in_at", `${fromISO}T00:00:00+07:00`).lte("checked_in_at", `${toISO}T23:59:59+07:00`)
    .order("checked_in_at", { ascending: false }).limit(20000);
  if (error) throw error;
  return data || [];
}

export async function listStageChanges(fromISO, toISO) {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("lead_stage_changes").select("lead_id, from_stage, to_stage, changed_by, changed_at")
    .eq("org_id", orgId).gte("changed_at", `${fromISO}T00:00:00+07:00`).lte("changed_at", `${toISO}T23:59:59+07:00`)
    .order("changed_at", { ascending: true }).limit(20000);
  if (error) throw error;
  return data || [];
}

// ---- CHAT MASUK DARI IKLAN (webhook Cekat.ai) ----
// Owner membuat/mengambil kunci webhook organisasinya (hanya bila saklar lead_webhook menyala).
export async function ensureChatChannel(rotate = false) {
  const { data, error } = await supabase.rpc("ensure_chat_channel", { p_rotate: rotate });
  if (error) throw error;
  return data;
}
export async function getChatWebhookLog() {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("chat_webhook_log").select("id, received_at, event, ok, note, payload")
    .eq("org_id", orgId).order("received_at", { ascending: false }).limit(20);
  if (error) throw error;
  return data || [];
}
// Semua percakapan chat yang terlihat oleh pengguna (owner dan manager: seluruh organisasi), untuk peringatan chat belum dibalas.
// Efek rekomendasi AI untuk organisasi pemanggil (owner/manager): jumlah, ditindaklanjuti, maju tahap, menang, kalah.
export async function getRecommendationEffect(days = 90) {
  const { data, error } = await supabase.rpc("get_recommendation_effect", { p_days: days });
  if (error) throw error;
  return data;
}
// Umpan balik eksplisit penerima: "used" atau "not_useful".
export async function rateRecommendation(id, feedback) {
  const { error } = await supabase.rpc("rate_recommendation", { p_id: id, p_feedback: feedback });
  if (error) throw error;
}

export async function listChatWaiting() {
  const { data, error } = await supabase.from("lead_conversations").select("id, lead_id, platform, campaign, last_inbound_at, last_outbound_at")
    .not("lead_id", "is", null).order("last_inbound_at", { ascending: false, nullsFirst: false }).limit(500);
  if (error) throw error;
  return data || [];
}
// Prospek hot (saklar prospek_chat): percakapan yang sudah menunjukkan niat beli, terbaru dulu.
export async function listHotConversations() {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("lead_conversations").select("id, lead_id, contact_name, contact_phone, platform, hot_at, hot_reason")
    .eq("org_id", orgId).not("hot_at", "is", null).order("hot_at", { ascending: false }).limit(200);
  if (error) throw error;
  return data || [];
}
// Percakapan satu lead + pesannya (urut waktu). null bila lead tidak punya percakapan.
export async function getLeadConversation(leadId) {
  const { data: conv, error } = await supabase.from("lead_conversations").select("*").eq("lead_id", leadId).order("last_message_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  if (!conv) return { conv: null, messages: [] };
  const { data: messages, error: mErr } = await supabase.from("lead_messages").select("id, direction, body, media_url, sender_name, sent_at")
    .eq("conversation_id", conv.id).order("sent_at", { ascending: true }).limit(500);
  if (mErr) throw mErr;
  return { conv, messages: messages || [] };
}

// ---- BIAYA IKLAN (tab Laporan: impor dari Meta/TikTok/Google Ads) ----
export async function listAdSpend(fromISO, toISO) {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("ad_spend").select("platform, campaign, day, spend, impressions, clicks, results")
    .eq("org_id", orgId).gte("day", fromISO).lte("day", toISO).order("day", { ascending: true }).limit(20000);
  if (error) throw error;
  return data || [];
}

// Impor ulang baris yang sama (platform + kampanye + tanggal) memperbarui angkanya, bukan menggandakan.
export async function importAdSpend(rows) {
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  const payload = rows.map((r) => ({ org_id: orgId, created_by: uid, platform: r.platform, campaign: r.campaign || "", day: r.day, spend: r.spend, impressions: r.impressions || 0, clicks: r.clicks || 0, results: r.results || 0 }));
  for (let i = 0; i < payload.length; i += 500) {
    const { error } = await supabase.from("ad_spend").upsert(payload.slice(i, i + 500), { onConflict: "org_id,platform,campaign,day" });
    if (error) throw error;
  }
  return payload.length;
}

export async function deleteAdSpendRange(fromISO, toISO) {
  const orgId = await getMyOrgId();
  const { error } = await supabase.from("ad_spend").delete().eq("org_id", orgId).gte("day", fromISO).lte("day", toISO);
  if (error) throw error;
}

// ---- PENGELUARAN IKLAN PER MARKETING (15 Okt 2026) ----
// RLS: marketing hanya melihat & mengubah miliknya; owner & manager melihat semua.
export async function listAdExpenses(fromISO, toISO) {
  const { data, error } = await supabase.from("ad_expenses").select("id, user_id, day, platform, campaign, amount, note")
    .gte("day", fromISO).lte("day", toISO).order("day", { ascending: false }).limit(5000);
  if (error) throw error;
  return data || [];
}

export async function addAdExpense({ userId, day, platform, campaign = "", amount, note = "" }) {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("ad_expenses")
    .insert({ org_id: orgId, user_id: userId, day, platform: String(platform || "").trim(), campaign: String(campaign || "").trim(), amount: Number(amount) || 0, note: String(note || "").trim() })
    .select("id").single();
  if (error) throw error;
  return data;
}

export async function deleteAdExpense(id) {
  const { error } = await supabase.from("ad_expenses").delete().eq("id", id);
  if (error) throw error;
}

// Budget bulanan per marketing (period = "YYYY-MM"). Hanya owner & manager yang menyimpan.
export async function listAdBudgets(period) {
  const { data, error } = await supabase.from("ad_budgets").select("user_id, amount").eq("period", period);
  if (error) throw error;
  return data || [];
}

export async function setAdBudget({ userId, period, amount }) {
  const orgId = await getMyOrgId();
  const { error } = await supabase.from("ad_budgets")
    .upsert({ org_id: orgId, user_id: userId, period, amount: Number(amount) || 0, updated_at: new Date().toISOString() }, { onConflict: "org_id,user_id,period" });
  if (error) throw error;
}

// ---- DEAL TRANSAKSI (1 perusahaan bisa banyak transaksi/repeat order) ----
export async function getDealTransactions() {
  // Transaksi dari lead yang sudah dihapus (soft delete) tidak ikut dimuat, supaya tidak tampil di Report.
  const { data, error } = await supabase.from("deal_transactions").select("*, leads!inner(id)").is("leads.deleted_at", null).order("deal_date", { ascending: false });
  if (error) throw error;
  return data || [];
}

// Jumlah menang dan kalah per KEJADIAN perpindahan tahap (repeat order dihitung tiap kali menang).
export async function getOutcomeEvents(fromISO = null, toISO = null) {
  const { data, error } = await supabase.rpc("outcome_events", { p_from: fromISO, p_to: toISO });
  if (error) throw error;
  return data || { won: 0, lost: 0, by_user: [] };
}

// Edit data faktur lead yang sudah menang (pipeline faktur MAP): nilai, tanggal, dan no. faktur.
// Transaksi terakhir lead ikut diperbarui supaya omzet di Deal, Team, dan Report ikut berubah.
export async function updateFaktur(lead, { value, date, invoice_number, payment_type }) {
  cekNilaiDeal(value);
  const { data: last, error: e1 } = await supabase.from("deal_transactions").select("id")
    .eq("lead_id", lead.id).order("deal_date", { ascending: false }).order("created_at", { ascending: false }).limit(1).maybeSingle();
  if (e1) throw e1;
  // No. faktur hanya diubah kalau dikirim. Dialog edit faktur tidak lagi mengisinya, jadi faktur yang sudah ada tetap.
  const fakturPatch = invoice_number === undefined ? {} : { invoice_number: invoice_number?.trim() || null };
  // Tipe payment disimpan per transaksi juga, supaya transaksi lama tidak ikut berubah saat transaksi baru dipilih.
  const tipePatch = payment_type === undefined ? {} : { payment_type: payment_type || null };
  if (last) {
    const { error } = await supabase.from("deal_transactions").update({ deal_value: value, deal_date: date, ...fakturPatch, ...tipePatch }).eq("id", last.id);
    if (error) throw error;
  } else {
    await addDealTransaction({ lead_id: lead.id, lead_name: lead.name, deal_date: date, deal_value: value, product_type: lead.product, invoice_number, payment_type });
  }
  const paymentPatch = payment_type === undefined ? {} : { payment_type: payment_type || null };
  const { error } = await supabase.from("leads").update({ deal_value: value, deal_date: date, ...fakturPatch, ...paymentPatch }).eq("id", lead.id);
  if (error) throw error;
}

// Semua transaksi deal satu lead, urut tanggal. Dipakai di form lead untuk menampilkan tiap transaksi.
export async function getLeadDealTransactions(leadId) {
  const { data, error } = await supabase.from("deal_transactions")
    .select("id, deal_date, deal_value, invoice_number, product_type, payment_type")
    .eq("lead_id", leadId).order("deal_date", { ascending: true }).order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

// Tipe pembayaran satu transaksi.
export async function updateDealTxPayment(id, payment_type) {
  const { error } = await supabase.from("deal_transactions").update({ payment_type: payment_type || null }).eq("id", id);
  if (error) throw error;
}

// No. faktur satu transaksi (repeat order: tiap transaksi punya faktur sendiri).
export async function updateDealTxInvoice(id, invoice_number) {
  const { error } = await supabase.from("deal_transactions").update({ invoice_number: invoice_number?.trim() || null }).eq("id", id);
  if (error) throw error;
}

export async function addDealTransaction({ lead_id, lead_name, deal_date, deal_value, tonnage, tonnage_unit, chemical, product_type, sph_number, invoice_number, payment_type }) {
  cekNilaiDeal(deal_value);
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.from("deal_transactions").insert({
    user_id: uid, org_id: orgId, lead_id, lead_name, deal_date: deal_date || null,
    deal_value: Number(deal_value) || 0, tonnage: Number(tonnage) || 0,
    tonnage_unit: tonnage_unit || "ton", chemical: chemical || "",
    product_type: product_type?.trim() || null,
    sph_number: sph_number?.trim() || null, invoice_number: invoice_number?.trim() || null,
    payment_type: payment_type || null,
  }).select().single();
  if (error) throw error;
  // Transaksi deal berarti lead sudah menang: tahapnya ikut pindah ke tahap menang kalau belum.
  // Transaksi sudah tercatat di atas, jadi pemicu otomatis tidak menulis transaksi ganda.
  // Gagal pindah tahap tidak boleh membatalkan transaksi yang sudah tercatat (nanti disimpan ulang jadi dobel).
  try {
    const stages = await getStages();
    const wonKey = stages.find((s) => s.type === "won")?.key;
    const { data: lead } = await supabase.from("leads").select("stage_key").eq("id", lead_id).maybeSingle();
    if (wonKey && lead && !stages.some((s) => s.key === lead.stage_key && s.type === "won")) {
      const { error: e2 } = await supabase.from("leads").update({ stage_key: wonKey }).eq("id", lead_id);
      if (e2) console.warn("Pindah tahap ke menang gagal:", e2.message);
    }
  } catch (e) {
    console.warn("Pindah tahap ke menang gagal:", e?.message || e);
  }
  return data;
}

export async function deleteDealTransaction(id) {
  const { error } = await supabase.from("deal_transactions").delete().eq("id", id);
  if (error) throw error;
}

// ---- SMART IMPORT (AI baca layout Excel yang formatnya ga standar) ----
export async function smartImportMap(sampleRows) {
  const { data, error } = await supabase.functions.invoke("smart-import-map-ts", { body: { sampleRows } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Smart Import AI gagal diproses");
  }
  return data;
}

// ---- BULK IMPORT ----
export async function bulkInsertLeads(leads) {
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  // Insert massal: baris yang tidak memuat sebuah kolom dikirim sebagai NULL, padahal parent_company
  // dan group_holding NOT NULL. Hirarki hanya mengisi sebagian baris, jadi kedua kolom itu SELALU
  // diisi di semua baris ("" kalau kosong) supaya semua baris punya kunci yang sama.
  const rows = leads.map((l) => ({
    user_id: uid, org_id: orgId, assigned_to: l.assigned_to || uid, ...l,
    name: upperName(l.name), phone: sanitizePhone(l.phone),
    parent_company: l.parent_company || "", group_holding: l.group_holding || "",
  }));
  const { data, error } = await supabase.from("leads").insert(rows).select("id, name");
  if (error) throw error;
  return data;
}

// ---- COMPETITORS ----
export async function getCompetitors() {
  const { data, error } = await supabase
    .from("competitors")
    .select("*, competitor_usages(id, company, product, price, quantity)")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data || []).map((c) => ({ ...c, usages: c.competitor_usages || [] }));
}
export async function upsertCompetitor(comp) {
  const uid = await currentUserId();
  const orgId = await getMyOrgId();
  const row = { user_id: uid, org_id: orgId, name: comp.name, background: comp.background || "", product: comp.product || "", notes: comp.notes || "" };
  let compId = comp.id;
  if (compId) { const { error } = await supabase.from("competitors").update(row).eq("id", compId); if (error) throw error; }
  else { const { data, error } = await supabase.from("competitors").insert(row).select("id").single(); if (error) throw error; compId = data.id; }

  // BUG FIX (audit 16 Sep 2026): sebelumnya DELETE semua usage lama DULU
  // baru INSERT yang baru - kalau insert-nya gagal di tengah (network blip,
  // dst), data usage yang lama udah KEHAPUS PERMANEN, gak ada cara balikin.
  // Sekarang urutannya dibalik: INSERT dulu (data lama tetep aman kalau
  // langkah ini gagal), baru DELETE baris LAMA doang (id di luar yang baru
  // aja diinsert) - insert gagal = gak ada satupun data yang kehapus.
  const usages = (comp.usages || []).filter((u) => u.company || u.product || u.price || u.quantity);
  let newIds = [];
  if (usages.length) {
    const rows = usages.map((u) => ({ user_id: uid, org_id: orgId, competitor_id: compId, company: u.company || "", product: u.product || "", price: u.price || "", quantity: u.quantity || "" }));
    const { data: inserted, error } = await supabase.from("competitor_usages").insert(rows).select("id");
    if (error) throw error;
    newIds = (inserted || []).map((r) => r.id);
  }
  let delQuery = supabase.from("competitor_usages").delete().eq("competitor_id", compId);
  if (newIds.length) delQuery = delQuery.not("id", "in", `(${newIds.join(",")})`);
  const { error: delErr } = await delQuery;
  if (delErr) console.error("Gagal membersihkan baris usage lama (data baru tetap tersimpan aman):", delErr);
  return compId;
}
export async function deleteCompetitor(id) {
  const { error } = await supabase.from("competitors").delete().eq("id", id);
  if (error) throw error;
}

// ---- ADVISOR ----
export async function getAdvisorHistory() {
  const { data, error } = await supabase.from("advisor_runs").select("*").order("run_date", { ascending: false }).limit(7);
  if (error) throw error;
  return data || [];
}

// Ambil hasil digest HARI INI doang - dipake buat kartu "Good Morning" di
// Dashboard. Balikin null kalau belum ada (misal weekend, atau cron belum
// jalan) - biar UI bisa nampilin state kosong yang jelas, bukan error.
// BUG FIX (16 Sep 2026, ketauan pas audit): sebelumnya pake tanggal UTC
// (`new Date().toISOString().slice(0,10)`) buat nyari `run_date`, padahal
// `run_date` disimpen sama daily-digest berdasarkan tanggal WIB - buat user
// yang buka Dashboard jam 00:00-06:59 WIB, tanggal UTC-nya masih "kemarin"
// jadi kartu "Good Morning" salah nampilin (null/kosong) padahal digest
// hari ini udah ada. Disamain ke todayISO() (WIB/lokal).
export async function getTodayAdvisorRun() {
  const today = todayISO();
  const { data, error } = await supabase.from("advisor_runs").select("*").eq("run_date", today).maybeSingle();
  if (error) throw error;
  return data || null;
}

// "Skor Kualitas Memori" (16 Sep 2026) - SENGAJA dipisah dari advisor_runs/
// daily-digest (permintaan Nando: mesin AI sendiri, cron sendiri, gak
// nebeng jadwal AI Advisor). Dihitung org-wide oleh edge function
// memory-health-check (cron sendiri, lihat jobname nexto-memory-health-check),
// disimpen 1 baris per org di org_memory_health.
// Google Sheet (25 Okt 2026): ekspor laporan ke Sheet baru. Khusus paket Enterprise, semua peran.
async function callGoogleSheets(action, extra = {}) {
  const { data, error } = await supabase.functions.invoke("google-sheets", { body: { action, ...extra } });
  if (error) {
    let specificMsg = null;
    try { specificMsg = (await error.context.json())?.error; } catch (_) {}
    throw new Error(specificMsg || error.message || "Gagal memproses Google Sheet");
  }
  if (data?.error) throw new Error(data.error);
  return data;
}
// tabs: [{ title, rows }]. Data dibaca dari layar laporan, jadi sudah dibatasi RLS dan filter yang sama.
export const exportLeadsToSheet = (tabs) => callGoogleSheets("export", { tabs });
export const connectGoogleSheets = () => callGoogleSheets("connect");

// Komposisi konteks AI untuk user yang login (panel "Konteks AI" di dashboard).
export async function getMyAiContext() {
  const orgId = await getMyOrgId();
  const { data, error } = await supabase.rpc("get_my_ai_context", { p_org: orgId });
  if (error) throw error;
  return data;
}

export async function getMemoryHealth() {
  const orgId = await getMyOrgId();
  const uid = await currentUserId();
  const { data, error } = await supabase.from("member_memory_health").select("*").eq("org_id", orgId).eq("user_id", uid).maybeSingle();
  if (error) throw error;
  return data || null;
}

// "Pipeline Review" - laporan kesehatan pipeline yang di-generate OTOMATIS
// 2x/bulan lewat cron (edge function pipeline-review), bukan on-demand.
// Cuma nampilin yang PALING BARU di Dashboard.
export async function getLatestPipelineReview() {
  const { data, error } = await supabase.from("pipeline_reviews").select("*").order("generated_at", { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data || null;
}

// ---- BACKUP / EXPORT SEMUA DATA ----
export async function exportAllData() {
  const [leadsRes, compRes, stagesRes, settingsRes, advisorRes] = await Promise.all([
    supabase.from("leads").select("*, progress_notes(id, note_date, text)"),
    supabase.from("competitors").select("*, competitor_usages(id, company, product, price, quantity)"),
    supabase.from("stages").select("*").order("position"),
    supabase.from("settings").select("*").maybeSingle(),
    supabase.from("advisor_runs").select("*").order("run_date", { ascending: false }),
  ]);
  if (leadsRes.error) throw leadsRes.error;
  if (compRes.error) throw compRes.error;
  if (stagesRes.error) throw stagesRes.error;
  return {
    exported_at: new Date().toISOString(),
    app: "Nexto",
    leads: leadsRes.data || [],
    competitors: compRes.data || [],
    stages: stagesRes.data || [],
    settings: settingsRes.data || null,
    advisor_history: advisorRes.data || [],
  };
}

// ---- MERGE LEADS ----
const MERGE_FILLABLE_FIELDS = [
  "category", "company_type", "email", "phone", "key_person", "key_person_title",
  "product", "city", "province", "website", "sales_owner", "background", "chemical",
  "priority", "next_action", "visit_date", "visit_meet", "visit_agenda",
  "deal_date", "deal_value", "tonnage", "tonnage_unit", "last_contact", "verified", "source",
];
export function computeMergeFill(keepLead, mergeLead) {
  const fill = {};
  for (const f of MERGE_FILLABLE_FIELDS) {
    const kv = keepLead[f]; const mv = mergeLead[f];
    const kEmpty = kv === null || kv === undefined || kv === "" || kv === 0 || kv === false;
    const mHas = mv !== null && mv !== undefined && mv !== "" && mv !== 0 && mv !== false;
    if (kEmpty && mHas) fill[f] = mv;
  }
  return fill;
}
// Gabung duplikat lewat fungsi database: semua data anak pindah ke lead yang dipertahankan, lalu duplikat dihapus.
// Kalau akun tidak diizinkan (mis. sales di Enterprise), server menolak dan tidak mengubah apa pun.
export async function mergeLeads(keepId, mergeId, fillFields) {
  const { error } = await supabase.rpc("merge_leads", { p_keep: keepId, p_drop: mergeId, p_fill: fillFields && Object.keys(fillFields).length ? fillFields : null });
  if (error) throw error;
}

// ---- GOOGLE CALENDAR LINK ----
const GOOGLE_CLIENT_ID = "351973989384-gss200qb94ofeg27dnig8uof3rufikqo.apps.googleusercontent.com";
const GOOGLE_REDIRECT_URI = "https://cewggulyfshnbebcpyui.supabase.co/functions/v1/google-oauth-callback";

export async function getGoogleCalendarLink() {
  const { data } = await supabase.from("google_calendar_links").select("*").maybeSingle();
  return data || null;
}

export async function connectGoogleCalendar() {
  const uid = await currentUserId();
  const state = crypto.randomUUID();
  const expires = new Date(Date.now() + 10 * 60000).toISOString();
  const { error } = await supabase.from("google_oauth_states").insert({ state, user_id: uid, expires_at: expires });
  if (error) throw error;

  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: GOOGLE_REDIRECT_URI,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/userinfo.email",
    access_type: "offline",
    prompt: "consent",
    state,
  });
  window.location.href = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function disconnectGoogleCalendar() {
  const uid = await currentUserId();
  const { error } = await supabase.from("google_calendar_links").delete().eq("user_id", uid);
  if (error) throw error;
}

// ---- BULK SYNC CALENDAR ----
export async function bulkSyncCalendar() {
  const { data, error } = await supabase.functions.invoke("sync-calendar-bulk");
  if (error) throw error;
  return data;
}

// ---- NEX (komunitas gaya sosmed) ----
export async function getCommunityDisplayName() {
  const s = await getSettings();
  return s.community_display_name || "";
}
export async function uploadCommunityImage(file) {
  file = await compressImage(file, { maxSide: 1600 });
  const uid = await currentUserId();
  const ext = file.name.split(".").pop() || "jpg";
  const path = `${uid}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const { error } = await supabase.storage.from("community-images").upload(path, file);
  if (error) throw error;
  const { data } = supabase.storage.from("community-images").getPublicUrl(path);
  return data.publicUrl;
}

export async function getCommunityPosts() {
  const uid = await currentUserId();
  const { data, error } = await supabase
    .from("community_posts")
    .select("*, community_replies(id), community_likes(user_id)")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data || []).map((p) => ({
    ...p,
    replyCount: (p.community_replies || []).length,
    likeCount: (p.community_likes || []).length,
    likedByMe: (p.community_likes || []).some((l) => l.user_id === uid),
  }));
}

export async function createCommunityPost({ body, imageUrls }) {
  const uid = await currentUserId();
  const displayName = (await getCommunityDisplayName()) || "User Nexto";
  const { data, error } = await supabase.from("community_posts").insert({
    user_id: uid, author_name: displayName, body: body || "", image_urls: imageUrls || [],
  }).select().single();
  if (error) throw error;
  return data;
}

export async function deleteCommunityPost(id) {
  const { error } = await supabase.from("community_posts").delete().eq("id", id);
  if (error) throw error;
}

export async function toggleCommunityLike(postId, liked) {
  const uid = await currentUserId();
  if (liked) {
    const { error } = await supabase.from("community_likes").insert({ post_id: postId, user_id: uid });
    if (error) throw error;
  } else {
    const { error } = await supabase.from("community_likes").delete().eq("post_id", postId).eq("user_id", uid);
    if (error) throw error;
  }
}

export async function incrementCommunityShare(postId) {
  const { error } = await supabase.rpc("increment_share_count", { p_post_id: postId });
  if (error) throw error;
}

export async function getReplies(postId) {
  const { data, error } = await supabase.from("community_replies").select("*").eq("post_id", postId).order("created_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

export async function addReply(postId, body) {
  const uid = await currentUserId();
  const displayName = (await getCommunityDisplayName()) || "User Nexto";
  const { data, error } = await supabase.from("community_replies").insert({ post_id: postId, user_id: uid, author_name: displayName, body }).select().single();
  if (error) throw error;
  return data;
}

export async function deleteReply(id) {
  const { error } = await supabase.from("community_replies").delete().eq("id", id);
  if (error) throw error;
}

export async function getCurrentUserId() {
  const { data } = await supabase.auth.getUser();
  return data?.user?.id || null;
}

// ---- JEMPOL AI (17 Okt 2026): penilaian like/dislike per user untuk digest, draft, dan fitur AI lain. ----
export async function getMyAiRating(feature, refKey) {
  const uid = await getCurrentUserId();
  if (!uid) return null;
  const { data, error } = await supabase.from("ai_feedback").select("rating").eq("user_id", uid).eq("feature", feature).eq("ref_key", refKey).maybeSingle();
  if (error) throw error;
  return data?.rating ?? null;
}
export async function setAiRating(feature, refKey, rating, snapshot = null) {
  const uid = await getCurrentUserId();
  const orgId = await getMyOrgId();
  if (!uid || !orgId) throw new Error("Belum login.");
  const row = { org_id: orgId, user_id: uid, feature, ref_key: refKey, rating, updated_at: new Date().toISOString() };
  if (snapshot !== null) row.snapshot = snapshot;
  const { error } = await supabase.from("ai_feedback").upsert(row, { onConflict: "user_id,feature,ref_key" });
  if (error) throw error;
}
export async function getMyAiRatings(feature) {
  const uid = await getCurrentUserId();
  if (!uid) return [];
  const { data, error } = await supabase.from("ai_feedback").select("ref_key, rating").eq("user_id", uid).eq("feature", feature);
  if (error) throw error;
  return data || [];
}

// ---- DATA CLEANUP ----
export async function getSuggestedCategories() {
  const { data, error } = await supabase.functions.invoke("suggest-categories");
  if (error) throw error;
  return data.suggestions || [];
}

// BUG FIX (audit 16 Sep 2026): dua-duanya sebelumnya gak ngecek `error` dari
// Supabase - kalau salah satu update gagal (RLS/network/transient error),
// caller (DataCleanupModal) tetep nganggep sukses (nutup modal, update state
// lokal seolah semua keupdate) padahal row-nya di database gak berubah.
export async function bulkUpdateCategory(updates) {
  for (const u of updates) {
    const { error } = await supabase.from("leads").update({ category: u.suggested }).eq("id", u.id);
    if (error) throw error;
  }
}

export async function bulkMarkLost(leadIds, lostStageKey) {
  const { error } = await supabase.from("leads").update({ stage_key: lostStageKey }).in("id", leadIds);
  if (error) throw error;
}
