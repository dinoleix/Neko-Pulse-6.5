import { adminDb, tenantMode, LateLeaveError } from '../server/lateLeave/access.ts';
import { pairingAction, issueQr, clockQr, clockPin, requireDevice, configRef, sameOrigin } from '../server/kioskPairing.ts';
export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  try {
    const db = adminDb(); const action = req.body?.action; const tenantId = String(req.body?.tenantId || '');
    if (tenantMode() && !/^[A-Za-z0-9_-]{1,128}$/.test(tenantId)) throw new LateLeaveError(400, 'Open the Time Clock using your business link.');
    if (tenantMode()) { const tenant = (await db.collection('tenants').doc(tenantId).get()).data(); if (!tenant || tenant.accessBlocked === true) throw new LateLeaveError(403, 'Business access is unavailable.'); }
    let result: any;
    if (['pairStart', 'pairStatus', 'devices', 'approve', 'revoke'].includes(action)) result = await pairingAction(db, req, res, tenantId);
    else if (action === 'qr') result = await issueQr(db, req, res, tenantId);
    else if (action === 'scan') result = await clockQr(db, req, tenantId);
    else if (action === 'clock') result = await clockPin(db, req, res, tenantId);
    else if (action === 'config') {
      sameOrigin(req); const device = await requireDevice(db, req, tenantId, res);
      const [config, app] = await Promise.all([configRef(db, tenantId, 'attendanceConfig').get(), configRef(db, tenantId, 'appConfig').get()]);
      result = { outletId: device.outletId, label: device.label, attendanceConfig: { enableQrScan: config.data()?.enableQrScan !== false, enablePinCode: config.data()?.enablePinCode !== false }, timezone: app.data()?.timezone || 'Asia/Kolkata' };
    } else throw new LateLeaveError(400, 'Unknown tablet request.');
    return res.status(200).json(result);
  } catch (e: any) {
    if (e instanceof LateLeaveError) return res.status(e.status).json({ error: e.message });
    console.error('Tablet attendance request failed:', e?.code || 'server-error');
    return res.status(503).json({ error: 'Tablet attendance is unavailable. Please retry or contact the owner.' });
  }
}
