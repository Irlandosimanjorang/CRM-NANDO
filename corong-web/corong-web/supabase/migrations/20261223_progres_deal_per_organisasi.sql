-- Panel Progres deal di tab Leads dibuka per organisasi (23 Des 2026). Sebelumnya hanya BSB.
-- Daftar organisasi yang boleh melihat ada di progres_deal_org. Aturan akses baris tetap: marketing melihat deal miliknya,
-- owner dan manager melihat semua deal organisasinya.

create table if not exists public.progres_deal_org (
  org_id uuid primary key,
  dibuka_at timestamptz not null default now()
);
alter table public.progres_deal_org enable row level security;
revoke all on public.progres_deal_org from anon, authenticated;

insert into public.progres_deal_org (org_id) values ('43a0f3e6-e4fd-4db1-ba75-26a6a8e8dbc0') on conflict do nothing;

-- Organisasi akun simanjorangirlando@gmail.com.
insert into public.progres_deal_org (org_id)
select om.org_id from public.organization_members om join auth.users u on u.id = om.user_id
 where lower(u.email) = 'simanjorangirlando@gmail.com'
on conflict do nothing;

-- Aturan akses baris tidak boleh membaca progres_deal_org langsung (tabelnya tertutup), jadi lewat fungsi ini.
create or replace function public.progres_deal_org_ids()
returns setof uuid language sql stable security definer set search_path = public
as $$ select d.org_id from public.progres_deal_org d; $$;
revoke all on function public.progres_deal_org_ids() from public, anon;
grant execute on function public.progres_deal_org_ids() to authenticated;

create or replace function public.progres_deal_boleh()
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.progres_deal_org d where d.org_id in (select public.my_org_ids()));
$$;
revoke all on function public.progres_deal_boleh() from public, anon;
grant execute on function public.progres_deal_boleh() to authenticated;

drop policy if exists marketing_progres_select on public.marketing_progres;
create policy marketing_progres_select on public.marketing_progres for select to authenticated
  using (
    org_id in (select public.progres_deal_org_ids())
    and org_id in (select public.my_org_ids())
    and (assigned_to = auth.uid() or public.my_role() in ('owner', 'manager'))
  );

-- Contoh untuk dilihat di panel: satu deal terbaru di Proyek Deal milik organisasi di atas diberi data progres contoh.
-- Journey menimpa baris ini dengan data asli saat proyeknya berubah. Tidak membuat lead baru.
do $$
declare v_lead public.leads%rowtype;
begin
  select l.* into v_lead from public.leads l
   where l.stage_key = 'proyek_deal' and l.deleted_at is null
     and l.org_id in (select d.org_id from public.progres_deal_org d where d.org_id <> '43a0f3e6-e4fd-4db1-ba75-26a6a8e8dbc0')
   order by l.updated_at desc limit 1;
  if not found then
    raise notice 'Belum ada kartu di Proyek Deal pada organisasi akun ini, jadi contoh tidak dibuat.';
    return;
  end if;
  insert into public.marketing_progres (lead_id, org_id, assigned_to, payload, sumber_waktu)
  values (v_lead.id, v_lead.org_id, v_lead.assigned_to, jsonb_build_object(
    'judul', coalesce(nullif(v_lead.nama_proyek, ''), v_lead.name),
    'customer', v_lead.name,
    'tahap_sekarang', 'produksi',
    'selesai', false,
    'nilai', 40000000,
    'terbayar', 20000000,
    'pcts', jsonb_build_array(100, 50, 100, 100, 45, 0, 0, 0, 0, 0),
    'tahap', jsonb_build_array(
      jsonb_build_object('key', 'deal', 'mulai', '2026-12-01', 'selesai', '2026-12-02'),
      jsonb_build_object('key', 'spk', 'mulai', '2026-12-05', 'selesai', '2026-12-09'),
      jsonb_build_object('key', 'spkp', 'mulai', '2026-12-09', 'selesai', '2026-12-12'),
      jsonb_build_object('key', 'produksi', 'mulai', '2026-12-13')),
    'termin', jsonb_build_array(
      jsonb_build_object('label', 'DP 50%', 'nominal', 20000000, 'tanggal_bayar', '2026-12-03'),
      jsonb_build_object('label', 'Pelunasan', 'nominal', 20000000, 'jatuh_tempo', '2027-01-15'))
  ), now())
  on conflict (lead_id) do update set payload = excluded.payload, sumber_waktu = excluded.sumber_waktu;
  raise notice 'Contoh dibuat untuk kartu: %', v_lead.name;
end $$;

notify pgrst, 'reload schema';
