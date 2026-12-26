-- WhatsApp Cloud API langsung ke Nexto (26 Des 2026), tanpa Cekat.
-- Alur: nomor bisnis WhatsApp terhubung ke Meta -> webhook wa-cloud-webhook menerima pesan masuk ->
-- pesan hanya disimpan bila nomor pengirim terdaftar di wa_lead_numbers milik marketing tersebut.
-- Nomor lain diabaikan dan tidak disimpan.

-- 1. Nomor bisnis yang terhubung ke organisasi. Hanya service role yang menulis.
create table if not exists public.wa_connections (
  phone_number_id text primary key,
  org_id uuid not null references public.organizations(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.wa_connections enable row level security;
revoke all on public.wa_connections from anon, authenticated;

-- 2. Daftar nomor lead per marketing. Diisi marketing sendiri.
create table if not exists public.wa_lead_numbers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  phone text not null check (phone ~ '^[0-9]{8,15}$'),
  lead_id uuid references public.leads(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (org_id, phone)
);
create index if not exists wa_lead_numbers_user_idx on public.wa_lead_numbers (user_id);
alter table public.wa_lead_numbers enable row level security;

drop policy if exists wa_lead_numbers_select on public.wa_lead_numbers;
create policy wa_lead_numbers_select on public.wa_lead_numbers for select to authenticated
  using (org_id in (select public.my_member_org_ids()));
drop policy if exists wa_lead_numbers_insert on public.wa_lead_numbers;
create policy wa_lead_numbers_insert on public.wa_lead_numbers for insert to authenticated
  with check (user_id = auth.uid() and org_id in (select public.my_member_org_ids()));
drop policy if exists wa_lead_numbers_delete on public.wa_lead_numbers;
create policy wa_lead_numbers_delete on public.wa_lead_numbers for delete to authenticated
  using (user_id = auth.uid());

-- 3. Pesan masuk dari nomor yang terdaftar. Hanya service role yang menulis; marketing pemilik nomor yang membaca.
create table if not exists public.wa_messages (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  phone text not null,
  direction text not null check (direction in ('in', 'out')),
  body text not null default '',
  wa_message_id text unique,
  sent_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists wa_messages_user_phone_idx on public.wa_messages (user_id, phone, sent_at desc);
alter table public.wa_messages enable row level security;

drop policy if exists wa_messages_select on public.wa_messages;
create policy wa_messages_select on public.wa_messages for select to authenticated
  using (user_id = auth.uid());
revoke insert, update, delete on public.wa_messages from anon, authenticated;
