-- Prospek hot dari chat (saklar organisasi prospek_chat), 28 Des 2026.
-- Percakapan ditandai saat pelanggan menunjukkan niat beli; menu Prospek Hot hanya menampilkan yang ditandai.
alter table public.lead_conversations add column if not exists hot_at timestamptz;
alter table public.lead_conversations add column if not exists hot_reason text not null default '';
create index if not exists lead_conversations_hot_idx on public.lead_conversations (org_id, hot_at desc) where hot_at is not null;
