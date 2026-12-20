import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

export class LateLeaveError extends Error { constructor(public status: number, message: string) { super(message); } }
export type Actor = {
  uid: string; scope: string; tenantId?: string; taggedTenantId?: string;
  canConfigure: boolean; canAttendance: boolean; canPeople: boolean; manager: boolean;
  allOutlets: boolean; outletIds: string[];
};
export const tenantMode = () => ['sandbox', 'enabled'].includes(process.env.TENANT_MODE || '');
export function adminDb() {
  if (!getApps().length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) throw new LateLeaveError(503, 'Attendance policy service is not configured.');
    initializeApp({ credential: cert(JSON.parse(raw)) });
  }
  return getFirestore();
}
const roleKey = (role: unknown) => String(role || '').trim().toLowerCase();
const ownerRole = (role: unknown) => ['owner', 'super admin', 'admin', 'system admin'].includes(roleKey(role));
export async function resolveActor(req: any, db: any): Promise<Actor> {
  const header = String(req.headers?.authorization || '');
  if (!/^Bearer \S+$/i.test(header)) throw new LateLeaveError(401, 'Sign in is required.');
  let user: any;
  try { user = await getAuth().verifyIdToken(header.replace(/^Bearer\s+/i, ''), true); }
  catch { throw new LateLeaveError(401, 'Your sign-in expired. Sign in again.'); }
  if (tenantMode()) {
    const tenantId = String(req.body?.tenantId || '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(tenantId)) throw new LateLeaveError(400, 'Select an active business.');
    const membership = await db.collection('tenantMemberships').doc(`${tenantId}_${user.uid}`).get();
    const member = membership.data();
    if (!membership.exists || member.uid !== user.uid || member.tenantId !== tenantId || member.active !== true) throw new LateLeaveError(403, 'No active membership in this business.');
    const configure = ['OWNER', 'ADMINISTRATOR'].includes(member.personType);
    const manager = configure || member.personType === 'MANAGER';
    return { uid: user.uid, scope: tenantId, tenantId, canConfigure: configure, canAttendance: manager, canPeople: configure,
      manager, allOutlets: configure || member.allOutlets === true, outletIds: Array.isArray(member.outletIds) ? member.outletIds : [] };
  }
  let profile = await db.collection('managers').doc(user.uid).get();
  if (!profile.exists) {
    const candidates = await db.collection('managers').where('authUid', '==', user.uid).limit(2).get();
    if (candidates.size === 1) profile = candidates.docs[0];
  }
  const manager = profile.exists && profile.data()?.active !== false;
  const data = profile.data() || {};
  const configure = manager && ownerRole(data.role);
  const matrix = manager ? (await db.collection('settings').doc('accessConfig').get()).data() || {} : {};
  const allowed = (module: string) => configure || manager && Array.isArray(matrix[module]) && matrix[module].includes(data.role);
  return { uid: user.uid, scope: 'legacy', taggedTenantId: String(process.env.LEGACY_TENANT_ID || data.tenantId || '') || undefined,
    canConfigure: configure, canAttendance: allowed('ATTENDANCE'), canPeople: allowed('EMPLOYEE'), manager,
    allOutlets: configure || data.allOutlets === true, outletIds: [...new Set([data.outletId, ...(Array.isArray(data.outletIds) ? data.outletIds : [])].filter(Boolean))] as string[] };
}
export function canAccessEmployee(actor: Actor, employee: any): boolean {
  if (actor.tenantId && employee.tenantId !== actor.tenantId) return false;
  if (!actor.tenantId && actor.taggedTenantId && employee.tenantId && employee.tenantId !== actor.taggedTenantId) return false;
  const own = employee.id === actor.uid || employee.authUid === actor.uid;
  return own || (actor.canAttendance || actor.canPeople) && (actor.allOutlets || actor.outletIds.includes(employee.outletId));
}
export async function employeeFor(db: any, actor: Actor, id: unknown) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new LateLeaveError(400, 'Choose an employee.');
  const doc = await db.collection('crew').doc(id).get();
  const employee = { ...doc.data(), id: doc.id };
  if (!doc.exists || !canAccessEmployee(actor, employee)) throw new LateLeaveError(403, 'This employee is outside your access.');
  return employee;
}
