import React, { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { kioskRequest } from '../services/kioskClient';
export const PairedKioskView: React.FC<{ tenantId?: string }> = ({ tenantId }) => {
  const [config, setConfig] = useState<any>(null); const [code, setCode] = useState(''); const [expires, setExpires] = useState(0);
  const [error, setError] = useState(''); const [notice, setNotice] = useState('Checking tablet approval…');
  const [qr, setQr] = useState(''); const [pin, setPin] = useState(''); const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now()); const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  useEffect(() => {
    let alive = true; let pending = false;
    const check = async () => {
      if (pending) return; pending = true;
      try {
        const state = await kioskRequest({ action: 'pairStatus', tenantId }); if (!alive) return;
        if (state.status !== 'ACTIVE') { setConfig(null); setQr(''); setNotice(state.status === 'PENDING' ? 'Waiting for owner approval…' : state.status === 'EXPIRED' ? 'Pairing code expired. Request a new code.' : state.status === 'REVOKED' ? 'Tablet approval revoked. Ask the owner to pair it again.' : 'This tablet needs owner approval.'); return; }
        const c = await kioskRequest({ action: 'config', tenantId }); if (!alive) return;
        setConfig(c); setCode(''); setNotice(''); setError('');
        if (c.attendanceConfig.enableQrScan) { const result = await kioskRequest({ action: 'qr', tenantId }); if (alive) { setQr(result.payload); setExpires(result.expiresAt); } }
        else setQr('');
      } catch (e: any) { if (alive) { setQr(''); setError(e.message); } } finally { pending = false; }
    };
    void check(); const timer = setInterval(check, 15000);
    return () => { alive = false; clearInterval(timer); };
  }, [tenantId]);
  useEffect(() => { if (canvas.current && qr) void QRCode.toCanvas(canvas.current, qr, { width: 320, margin: 3, errorCorrectionLevel: 'M' }).catch(() => setError('Unable to render QR. Please reload.')); }, [qr]);
  const pair = async () => { setBusy(true); setError(''); try { const r = await kioskRequest({ action: 'pairStart', tenantId }); setCode(r.code.match(/.{1,4}/g).join('-')); setExpires(r.expiresAt); setNotice('Ask the owner to approve this code in Attendance → Attendance tablets.'); } catch (e: any) { setError(e.message); } finally { setBusy(false); } };
  const clock = async () => { setBusy(true); setError(''); try { const r = await kioskRequest({ action: 'clock', tenantId, crewCode: pin }); setNotice(`${r.type === 'CHECK_IN' ? 'Checked in' : 'Checked out'}: ${r.crewName}`); setPin(''); } catch (e: any) { setError(e.message); } finally { setBusy(false); } };
  return <main className="fixed inset-0 overflow-auto bg-slate-900 text-white p-6 flex flex-col items-center gap-6">
    <header className="text-center"><h1 className="text-3xl font-bold">Neko Pulse · Store Time Clock</h1>{config && <p className="mt-2 text-emerald-300">{config.label} · {config.outletId}</p>}</header>
    {error && <p role="alert" className="text-amber-300 max-w-md text-center">{error}</p>}{notice && <p role="status" className="text-center max-w-lg">{notice}</p>}
    {!config ? <section className="text-center space-y-5"><h2 className="text-xl">Pair this tablet</h2>{code && expires > now && <><p className="text-3xl font-mono tracking-widest">{code}</p><p>Code expires in {Math.ceil((expires - now) / 1000)} seconds</p></>}
      <button disabled={busy || !!code && expires > now} onClick={() => void pair()} className="rounded-xl bg-emerald-600 px-6 py-3 disabled:opacity-50">Get pairing code</button></section> : <>
      {config.attendanceConfig.enableQrScan && <section className="text-center space-y-3"><h2 className="text-xl">Scan with your Neko Pulse app</h2>{qr && expires > now ? <canvas ref={canvas} className="rounded-xl max-w-full" /> : <p>Waiting for a fresh attendance QR…</p>}</section>}
      {config.attendanceConfig.enablePinCode && <form className="space-y-3 w-full max-w-xs" onSubmit={e => { e.preventDefault(); void clock(); }}><label className="block">Crew Code<input type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ''))} className="block mt-2 w-full text-slate-900 text-xl p-3 rounded-xl" /></label><button disabled={busy || pin.length < 4} className="bg-emerald-600 rounded-xl px-5 py-3 w-full disabled:opacity-50">Check In / Out</button></form>}
      <p className="text-xs text-slate-400 max-w-md text-center">Approved for this store. To change stores, the owner must revoke and pair this tablet again.</p>
    </>}
  </main>;
};
