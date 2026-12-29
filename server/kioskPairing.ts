import { createHash, randomBytes } from 'node:crypto';
import { getAuth } from 'firebase-admin/auth';
import { Timestamp, FieldValue } from 'firebase-admin/firestore';
import { resolveActor, LateLeaveError, tenantMode } from './lateLeave/access.ts';
const fail = (status: number, message: string): never => { throw new LateLeaveError(status, message); };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('hex');
const COOKIE = '__Host-neko-kiosk';
export const scopeFor = (tenantId: string) => tenantMode() ? tenantId : 'legacy';
export const configRef = (db: any, tenantId: string, name: string) => tenantMode() ? db.collection('tenantSettings').doc(tenantId).collection('config').doc(name) : db.collection('settings').doc(name);
export function sameOrigin(req: any) {
  const origin = req.headers?.origin;
  if (!origin || new URL(origin).host !== req.headers?.host) fail(403, 'Open the Time Clock on this site.');
}
function credential(req: any) {
  const value = String(req.headers?.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1) || '';
  return /^[a-f0-9]{64}$/.test(value) ? value : '';
}
function cookie(res: any, value: string) {
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=34560000`);
}
export async function activeStore(db: any, tenantId: string, outletId: string) {
  let q = db.collection('stores').where('outletId', '==', outletId);
  if (tenantMode()) q = q.where('tenantId', '==', tenantId);
  const stores = await q.limit(2).get();
  if (stores.size !== 1 || stores.docs[0].data().isActive === false) fail(403, 'This store is closed or unavailable.');
  return stores.docs[0];
}
export async function requireDevice(db: any, req: any, tenantId: string, res?: any) {
  const token = credential(req);
  if (!token) fail(403, 'This tablet needs owner approval.');
  const ref = db.collection('attendanceKioskDevices').doc(hash(token));
  const snap = await ref.get(); const data = snap.data();
  if (!data || data.scope !== scopeFor(tenantId) || data.status !== 'ACTIVE') fail(403, 'This tablet is not paired or its approval was revoked.');
  await activeStore(db, tenantId, data.outletId);
  if (res) cookie(res, token);
  return { ref, ...data, id: snap.id };
}
async function limit(db: any, key: string, max: number) {
  const ref = db.collection('attendanceKioskLimits').doc(hash(key));
  await db.runTransaction(async (tx: any) => {
    const data = (await tx.get(ref)).data(); const now = Date.now();
    const count = data?.until > now ? data.count + 1 : 1;
    if (count > max) fail(429, 'Too many attempts. Please wait a few minutes.');
    tx.set(ref, { count, until: data?.until > now ? data.until : now + 5 * 60000, expiresAt: Timestamp.fromMillis(now + 10 * 60000) });
  });
}
const safeDevice = (doc: any) => { const d = doc.data(); return { id: doc.id, label: d.label, outletId: d.outletId, status: d.status, approvedAt: d.approvedAt?.toDate?.().toISOString(), lastSeenAt: d.lastSeenAt?.toDate?.().toISOString() }; };
export async function pairingAction(db: any, req: any, res: any, tenantId: string) {
  const action = req.body.action; const scope = scopeFor(tenantId);
  if (action === 'pairStart') {
    sameOrigin(req);
    await limit(db, `start:${req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress}`, 10);
    // Retry on a registered tablet must never destroy its existing credential.
    try { await requireDevice(db, req, tenantId); fail(409, 'This tablet is already paired.'); } catch (e: any) { if (e.status !== 403) throw e; }
    const token = secret(); const id = hash(token); const code = randomBytes(6).toString('hex').toUpperCase();
    const now = Date.now(); const batch = db.batch();
    batch.create(db.collection('attendanceKioskDevices').doc(id), { scope, tenantId, status: 'PENDING', createdAt: FieldValue.serverTimestamp(), pairingExpiresAt: Timestamp.fromMillis(now + 5 * 60000) });
    batch.create(db.collection('attendanceKioskPairings').doc(code), { scope, deviceId: id, expiresAt: Timestamp.fromMillis(now + 5 * 60000), used: false });
    await batch.commit(); cookie(res, token);
    return { code, expiresAt: now + 5 * 60000 };
  }
  if (action === 'pairStatus') {
    sameOrigin(req);
    const token = credential(req); const doc = token ? await db.collection('attendanceKioskDevices').doc(hash(token)).get() : null;
    const d = doc?.data();
    if (!d || d.scope !== scope) return { status: 'UNPAIRED' };
    if (d.status === 'PENDING' && d.pairingExpiresAt.toMillis() < Date.now()) return { status: 'EXPIRED' };
    if (d.status === 'ACTIVE') { await requireDevice(db, req, tenantId, res); return { status: 'ACTIVE', outletId: d.outletId }; }
    return { status: d.status };
  }
  const actor = await resolveActor(req, db);
  if (!actor.canConfigure || actor.scope !== scope) fail(403, 'Only the owner or administrator can approve or revoke tablets.');
  sameOrigin(req);
  if (action === 'devices') {
    const [devices, stores] = await Promise.all([
      db.collection('attendanceKioskDevices').where('scope', '==', scope).where('status', '==', 'ACTIVE').get(),
      (tenantMode() ? db.collection('stores').where('tenantId', '==', tenantId) : db.collection('stores')).get(),
    ]);
    return { devices: devices.docs.map(safeDevice), stores: stores.docs.filter((s: any) => s.data().isActive !== false).map((s: any) => ({ outletId: s.data().outletId, name: s.data().name })) };
  }
  if (action === 'approve') {
    await limit(db, `approve:${actor.uid}`, 15);
    const code = String(req.body.code || '').replace(/[\s-]/g, '').toUpperCase();
    const label = String(req.body.label || '').trim(); const outletId = String(req.body.outletId || '');
    if (!/^[A-F0-9]{12}$/.test(code) || !label || label.length > 80) fail(400, 'Enter the tablet code, a name and a store.');
    const store = await activeStore(db, tenantId, outletId);
    await db.runTransaction(async (tx: any) => {
      const pRef = db.collection('attendanceKioskPairings').doc(code); const p = (await tx.get(pRef)).data();
      if (!p || p.scope !== scope || p.used || p.expiresAt.toMillis() <= Date.now()) fail(400, 'This pairing code is invalid, expired or already used.');
      const dRef = db.collection('attendanceKioskDevices').doc(p.deviceId); const d = (await tx.get(dRef)).data();
      const storeNow = (await tx.get(store.ref)).data();
      if (!d || d.scope !== scope || d.status !== 'PENDING' || storeNow?.isActive === false) fail(409, 'The tablet or store is no longer available.');
      tx.update(pRef, { used: true });
      tx.update(dRef, { status: 'ACTIVE', label, outletId, approvedBy: actor.uid, approvedAt: FieldValue.serverTimestamp() });
      tx.create(db.collection('attendanceKioskAudit').doc(), { scope, deviceId: p.deviceId, outletId, actorUid: actor.uid, action: 'APPROVED', createdAt: FieldValue.serverTimestamp() });
    });
    return { ok: true };
  }
  if (action === 'revoke') {
    const id = String(req.body.deviceId || ''); if (!/^[a-f0-9]{64}$/.test(id)) fail(400, 'Choose a tablet.');
    await db.runTransaction(async (tx: any) => {
      const ref = db.collection('attendanceKioskDevices').doc(id); const d = (await tx.get(ref)).data();
      if (!d || d.scope !== scope) fail(403, 'This tablet belongs to another business.');
      tx.update(ref, { status: 'REVOKED', revokedAt: FieldValue.serverTimestamp(), revokedBy: actor.uid });
      tx.create(db.collection('attendanceKioskAudit').doc(), { scope, deviceId: id, actorUid: actor.uid, action: 'REVOKED', createdAt: FieldValue.serverTimestamp() });
    });
    return { ok: true };
  }
  fail(400, 'Unknown tablet request.');
}
export async function issueQr(db: any, req: any, res: any, tenantId: string) {
  sameOrigin(req); const device = await requireDevice(db, req, tenantId, res);
  const config = (await configRef(db, tenantId, 'attendanceConfig').get()).data() || {};
  if (config.enableQrScan === false) fail(403, 'QR attendance is disabled.');
  const token = secret(); const expiresAt = Date.now() + 30000;
  // One current ticket per tablet keeps storage bounded and invalidates the previous QR.
  await device.ref.update({ qrHash: hash(token), qrExpiresAt: expiresAt, lastSeenAt: FieldValue.serverTimestamp() });
  return { payload: JSON.stringify({ type: 'NEKO_PAIRED_KIOSK', deviceId: device.id, token, tenantId }), expiresAt };
}
export async function clockQr(db: any, req: any, tenantId: string) {
  const token = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  let user: any; try { user = await getAuth().verifyIdToken(token, true); } catch { fail(401, 'Please sign in again.'); }
  const id = String(req.body.deviceId || ''); const ticket = String(req.body.token || '');
  if (!/^[a-f0-9]{64}$/.test(id) || !/^[a-f0-9]{64}$/.test(ticket)) fail(400, 'Scan an approved tablet QR.');
  if (tenantMode()) {
    const m = (await db.collection('tenantMemberships').doc(`${tenantId}_${user.uid}`).get()).data();
    if (!m || m.active !== true || m.uid !== user.uid || m.tenantId !== tenantId) fail(403, 'No active membership in this business.');
  }
  let q = db.collection('crew').where('authUid', '==', user.uid); if (tenantMode()) q = q.where('tenantId', '==', tenantId);
  const matches = await q.limit(2).get();
  let employee = matches.size === 1 ? matches.docs[0] : await db.collection('crew').doc(user.uid).get();
  if (!employee.exists || matches.size > 1) fail(403, 'Your employee profile needs an owner review.');
  const deviceRef = db.collection('attendanceKioskDevices').doc(id);
  const device = (await deviceRef.get()).data();
  if (!device || device.scope !== scopeFor(tenantId)) fail(403, 'This QR belongs to another business.');
  const store = await activeStore(db, tenantId, device.outletId);
  return recordAttendance(db, tenantId, deviceRef, employee, user.uid, store, ticket);
}
async function recordAttendance(db: any, tenantId: string, deviceRef: any, employee: any, uid: string, store: any, ticket?: string) {
  const id = deviceRef.id;
  return db.runTransaction(async (tx: any) => {
    const d = (await tx.get(deviceRef)).data(); const crew = (await tx.get(employee.ref)).data();
    const config = (await tx.get(configRef(db, tenantId, 'attendanceConfig'))).data() || {};
    const s = (await tx.get(store.ref)).data();
    if (ticket && tenantMode()) { const membership = (await tx.get(db.collection('tenantMemberships').doc(`${tenantId}_${uid}`))).data(); if (!membership || membership.active !== true || membership.uid !== uid || membership.tenantId !== tenantId) fail(403, 'No active membership in this business.'); }
    if (!d || d.status !== 'ACTIVE' || d.scope !== scopeFor(tenantId) || ticket && (d.qrExpiresAt <= Date.now() || d.qrHash !== hash(ticket))) fail(403, 'QR expired or tablet revoked. Scan the tablet again.');
    if (!crew || crew.active !== true || crew.dateOfLeaving && crew.dateOfLeaving < new Date().toISOString().slice(0, 10) || crew.outletId !== d.outletId || tenantMode() && crew.tenantId !== tenantId || crew.authUid && crew.authUid !== uid || s?.isActive === false || (ticket ? config.enableQrScan === false : config.enablePinCode === false)) fail(403, 'Attendance is not available for your profile at this store.');
    if (!ticket && config.permittedPinCrewIds?.length && !config.permittedPinCrewIds.includes(employee.id)) fail(403, 'Keypad access is restricted for this employee.');
    const aliases = [...new Set([employee.id, uid])];
    const pages = await Promise.all(aliases.map(crewId => {
      let logs = db.collection('attendanceLogs').where('crewId', '==', crewId);
      if (tenantMode()) logs = logs.where('tenantId', '==', tenantId);
      return tx.get(logs.orderBy('timestamp', 'desc').limit(5));
    }));
    const logs = pages.flatMap((p: any) => p.docs).sort((a: any, b: any) => (b.data().timestamp?.toMillis?.() || 0) - (a.data().timestamp?.toMillis?.() || 0));
    const last = logs[0]; const age = last ? (Date.now() - last.data().timestamp.toMillis()) / 60000 : Infinity;
    if (age < 5) fail(429, 'Already scanned recently. Wait 5 minutes between attendance actions.');
    let type = 'CHECK_IN'; let update: any;
    if (last?.data().type === 'CHECK_IN' && age < 840) type = 'CHECK_OUT';
    if (last?.data().type === 'CHECK_OUT') { const prior = logs.find((l: any) => l.data().type === 'CHECK_IN'); if (prior && Date.now() - prior.data().timestamp.toMillis() < 840 * 60000) { type = 'CHECK_OUT'; update = last.ref; } }
    const taggedTenant = tenantMode() ? tenantId : process.env.LEGACY_TENANT_ID || '';
    const record = { crewId: uid, crewName: crew.crewName, outletId: d.outletId, type, method: ticket ? 'QR_SCAN' : 'PIN', kioskDeviceId: id, timestamp: FieldValue.serverTimestamp(), ...(taggedTenant ? { tenantId: taggedTenant } : {}) };
    if (update) tx.update(update, { timestamp: record.timestamp, method: ticket ? 'QR_SCAN' : 'PIN', kioskDeviceId: id }); else tx.create(db.collection('attendanceLogs').doc(), record);
    return { type, crewName: crew.crewName };
  });
}

export async function clockPin(db: any, req: any, res: any, tenantId: string) {
  sameOrigin(req); const device = await requireDevice(db, req, tenantId, res);
  await limit(db, `pin:${device.id}`, 20);
  const pin = String(req.body?.crewCode || '');
  if (!/^\d{4,6}$/.test(pin)) fail(400, 'Enter a valid Crew Code.');
  let q = db.collection('crew').where('crewCode', '==', pin).where('active', '==', true);
  if (tenantMode()) q = q.where('tenantId', '==', tenantId);
  const matches = await q.limit(2).get();
  if (matches.size !== 1) fail(401, 'Crew Code not recognized.');
  const employee = matches.docs[0]; const store = await activeStore(db, tenantId, device.outletId);
  return recordAttendance(db, tenantId, device.ref, employee, employee.data().authUid || employee.id, store);
}
