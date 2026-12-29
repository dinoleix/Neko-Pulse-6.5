import React, { useEffect, useState } from 'react';
import { kioskRequest } from '../services/kioskClient';
export const AttendanceTablets: React.FC = () => {
  const [devices, setDevices] = useState<any[]>([]); const [stores, setStores] = useState<any[]>([]);
  const [code, setCode] = useState(''); const [label, setLabel] = useState(''); const [outletId, setOutletId] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [message, setMessage] = useState('');
  const load = async () => { const r = await kioskRequest({ action: 'devices' }, true); setDevices(r.devices); setStores(r.stores); };
  useEffect(() => { void load().catch(e => setError(e.message)); }, []);
  const perform = async (action: string, deviceId?: string) => {
    if (action === 'revoke' && !confirm('Revoke this tablet? Its QR and PIN attendance will stop immediately.')) return;
    setBusy(true); setError(''); setMessage('');
    try { await kioskRequest({ action, deviceId, code, label, outletId }, true); await load(); setCode(''); setMessage(action === 'approve' ? 'Tablet paired. It can now display attendance QR codes for the selected store.' : 'Tablet revoked.'); }
    catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  return <section className="space-y-4 rounded-2xl bg-white border border-slate-200 p-6">
    <h2 className="text-xl font-bold">Attendance tablets</h2>
    <p className="text-sm text-slate-600">Open Launch Kiosk on the store tablet and tap “Get pairing code”. Enter that code here and assign its store. Approval stays active until revoked; clearing tablet browser data requires pairing again.</p>
    {error && <p role="alert" className="text-red-700">{error}</p>}{message && <p role="status" className="text-emerald-700">{message}</p>}
    <div className="grid md:grid-cols-3 gap-3">
      <label className="text-sm">Pairing code<input className="block border rounded-lg p-2 w-full" value={code} onChange={e => setCode(e.target.value)} placeholder="12-character tablet code" autoComplete="off" /></label>
      <label className="text-sm">Tablet name<input className="block border rounded-lg p-2 w-full" maxLength={80} value={label} onChange={e => setLabel(e.target.value)} placeholder="Front counter tablet" /></label>
      <label className="text-sm">Store<select className="block border rounded-lg p-2 w-full" value={outletId} onChange={e => setOutletId(e.target.value)}><option value="">Choose store</option>{stores.map(s => <option key={s.outletId} value={s.outletId}>{s.name}</option>)}</select></label>
    </div>
    <button className="rounded-lg bg-emerald-700 text-white px-4 py-2 disabled:opacity-50" disabled={busy || !code || !label || !outletId} onClick={() => void perform('approve')}>Approve tablet</button>
    <ul className="space-y-3">{devices.map(d => <li key={d.id} className="border rounded-xl p-3 flex justify-between gap-3"><div><b>{d.label}</b><p className="text-sm">{stores.find(s => s.outletId === d.outletId)?.name || d.outletId}</p><p className="text-xs text-slate-500">Last connected: {d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : 'Awaiting first connection'}</p></div><button className="text-red-700" disabled={busy} onClick={() => void perform('revoke', d.id)}>Revoke</button></li>)}</ul>
    {!devices.length && <p className="text-sm text-slate-500">No approved tablets.</p>}
  </section>;
};
