import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import * as db from "../lib/db";
import { Panel, PanelHeader, EmptyState } from "../ui";

const fmtTime = (iso) => new Date(iso).toLocaleString("id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jakarta" });

// Menu Prospek Hot (saklar prospek_chat): pelanggan dari chat yang sudah menunjukkan niat beli.
// Aturan akses database: owner dan manager melihat semua, marketing hanya lead miliknya.
export default function ProspekHot({ active, leads, members, onOpenLead }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    setErr("");
    try { setRows(await db.listHotConversations()); }
    catch (e) { setErr(String(e?.message || e)); }
  }, []);
  useEffect(() => { if (active) load(); }, [active, load]);

  const leadById = Object.fromEntries(leads.map((l) => [l.id, l]));
  const nameOf = Object.fromEntries(members.map((m) => [m.user_id, m.name]));

  return (
    <Panel className="p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <PanelHeader title="Prospek Hot" />
        <button type="button" onClick={load} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-50"><RefreshCw size={13} /> Muat ulang</button>
      </div>
      <p className="mb-4 text-xs text-slate-500">Pelanggan dari chat WhatsApp yang sudah tertarik: mau pesan, minta survei atau penawaran, atau sudah diteruskan ke marketing.</p>

      {err && <div role="alert" className="mb-3 rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-700">{err}</div>}
      {!rows && !err && <p className="py-6 text-center text-xs text-slate-400">Memuat...</p>}
      {rows && rows.length === 0 && <EmptyState>Belum ada prospek hot. Pelanggan muncul di sini begitu chatnya menunjukkan niat beli.</EmptyState>}

      {rows && rows.length > 0 && (
        <ul className="divide-y divide-slate-100">
          {rows.map((r) => {
            const lead = leadById[r.lead_id];
            const phone = (r.contact_phone || lead?.phone || "").replace(/\D/g, "");
            return (
              <li key={r.id} className="grid gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_180px_160px_auto] sm:items-center">
                <div className="min-w-0">
                  <div className="truncate text-[14px] font-semibold text-ink">{lead?.name || r.contact_name || r.contact_phone || "Tanpa nama"}</div>
                  {phone && <a href={`https://wa.me/${phone}`} target="_blank" rel="noreferrer" className="text-xs text-emerald-700 hover:underline">+{phone}</a>}
                </div>
                <div className="text-xs text-slate-600">{r.hot_reason}<div className="text-[11px] text-slate-400">{fmtTime(r.hot_at)}</div></div>
                <div className="truncate text-xs text-slate-600">{nameOf[lead?.assigned_to] || ""}</div>
                <button type="button" disabled={!lead} onClick={() => onOpenLead(lead)} className="justify-self-start rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40 sm:justify-self-end">Buka lead</button>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
