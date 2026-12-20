import { FieldValue } from 'firebase-admin/firestore';
import { adminDb, canAccessEmployee, employeeFor, LateLeaveError, resolveActor } from '../server/lateLeave/access.ts';
import { keyFor, policyRef, policyState, readAll, reconcileEmployee, revisionRef } from '../server/lateLeave/reconcile.ts';
import { localDate, netLeaveDays, validDate, validateLateLeavePolicy, zonedInstant, LATE_LEAVE_START_DATE } from '../services/lateLeavePolicy.ts';
import type { LateLeaveException } from '../services/lateLeavePolicy.ts';

const send = (res: any, status: number, body: any) => res.status(status).json(body);
const clean = (value: any): any => Array.isArray(value) ? value.map(clean) : value && typeof value === 'object'
  ? typeof value.toDate === 'function' ? value.toDate().toISOString() : Object.fromEntries(Object.entries(value).filter(([key]) => !['updatedAt'].includes(key)).map(([key,item]) => [key, clean(item)])) : value;
export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed.' });
  if (!/^Bearer \S+$/i.test(String(req.headers?.authorization || ''))) return send(res, 401, { error: 'Sign in is required.' });
  try {
    const db = adminDb(); const actor = await resolveActor(req, db); const action = req.body?.action;
    const state = await policyState(db, actor);
    if (action === 'state') {
      if (!actor.canAttendance && !actor.canPeople) throw new LateLeaveError(403, 'Attendance management access is required.');
      return send(res, 200, clean({ policy: state.policy, configured: state.configured, canConfigure: actor.canConfigure, canApprove: actor.canAttendance, timezone: state.timezone, versions: state.versions }));
    }
    if (action === 'savePolicy') {
      if (!actor.canConfigure) throw new LateLeaveError(403, 'Only the owner or administrator can change the leave deduction policy.');
      const policy = validateLateLeavePolicy(req.body?.policy);
      for (const id of new Set([...policy.employeeIds, ...policy.exemptEmployeeIds])) await employeeFor(db, actor, id);
      const requestId = String(req.body?.requestId || '');
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) throw new LateLeaveError(400, 'A request ID is required.');
      const version = { ...policy, changedAt: new Date().toISOString(), changedBy: actor.uid, timezone: state.timezone };
      const parent = policyRef(db, actor); const ref = parent.collection('versions').doc(requestId);
      await db.runTransaction(async tx => {
        const [existing, head] = await Promise.all([tx.get(ref), tx.get(parent)]);
        if ((existing as any).exists) return;
        const previous = (head as any).data() || {};
        const changedAt = new Date(Math.max(Date.now(), Date.parse(previous.lastChangedAt || '') + 1 || 0)).toISOString();
        const sequence = Number(previous.revision || 0) + 1;
        tx.create(ref, { ...version, changedAt, sequence });
        tx.set(parent, { scope: actor.scope, ...(actor.tenantId ? { tenantId: actor.tenantId } : {}), currentVersionId: requestId, revision: sequence, lastChangedAt: changedAt, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        const config = actor.tenantId ? db.collection('tenantSettings').doc(actor.tenantId).collection('config').doc('attendanceConfig') : db.collection('settings').doc('attendanceConfig');
        tx.set(config, { lateLeaveConfigured: true }, { merge: true });
      });
      return send(res, 200, { ok: true });
    }
    if (action === 'summaries') {
      const ids = req.body?.employeeIds;
      if (!Array.isArray(ids) || !ids.length || ids.length > 20) throw new LateLeaveError(400, 'Choose 1–20 employees per request.');
      const summaries: any[] = [];
      for (const id of [...new Set(ids)]) {
        const employee = await employeeFor(db, actor, id);
        summaries.push(await reconcileEmployee(db, actor, employee, state));
      }
      return send(res, 200, clean({ summaries }));
    }
    const employee = await employeeFor(db, actor, req.body?.employeeId);
    if (action === 'summary') return send(res, 200, clean({ summary: await reconcileEmployee(db, actor, employee, state) }));
    if (action === 'entryAudit') {
      const entryId = String(req.body?.entryId || '');
      if (!/^[a-f0-9]{64}$/.test(entryId)) throw new LateLeaveError(400, 'Choose a deduction record.');
      const ref = db.collection('attendanceLateEntries').doc(entryId);
      const record = (await ref.get()).data();
      if (!record || record.scope !== actor.scope || record.employeeId !== employee.id) throw new LateLeaveError(403, 'This deduction is outside your access.');
      const audit = await readAll(ref.collection('audit'));
      return send(res, 200, clean({ audit: audit.sort((a,b) => a.revision - b.revision) }));
    }
    if (!actor.canAttendance && !(action === 'setOverride' && actor.canPeople)) throw new LateLeaveError(403, 'Attendance management access is required.');
    if ([employee.id, employee.authUid].includes(actor.uid)) throw new LateLeaveError(403, 'A different authorised manager must approve your own attendance or balance changes.');
    if (action === 'approveException') {
      const input = req.body?.exception;
      if (!input || !validDate(input.date) || input.date < LATE_LEAVE_START_DATE || !validDate(input.endDate || input.date)
        || !['LATE_ARRIVAL', 'TEMPORARY_EXIT'].includes(input.kind) || typeof input.reason !== 'string' || input.reason.trim().length < 3 || input.reason.length > 1000) throw new LateLeaveError(400, 'Enter the date, approved time window and a reason.');
      const startsAt = zonedInstant(input.date, input.startTime, state.timezone);
      const endsAt = zonedInstant(input.endDate || input.date, input.endTime, state.timezone);
      if (Date.parse(endsAt) <= Date.parse(startsAt) || Date.parse(endsAt) - Date.parse(startsAt) > 24 * 3600000) throw new LateLeaveError(400, 'Approved time windows must be positive and no longer than 24 hours.');
      // Past outlet changes must not grant the current store's manager authority over another store's shift.
      const entry = await db.collection('attendanceLateEntries').doc(keyFor(actor.scope, employee.id, input.date)).get();
      const aliases = [...new Set([employee.id, employee.authUid].filter(Boolean))] as string[];
      const rosterPages = await Promise.all(aliases.map(id => {
        let query = db.collection('shiftAssignments').where('crewId', '==', id).where('date', '==', input.date);
        if (actor.tenantId) query = query.where('tenantId', '==', actor.tenantId);
        return readAll(query);
      }));
      const rosterOutlets = [...new Set(rosterPages.flat().filter(row => !row.isDayOff).map(row => row.outletId))];
      if (rosterOutlets.length > 1) throw new LateLeaveError(409, 'This date has shifts in multiple outlets. Resolve the roster before approving permission.');
      const outletId = entry.data()?.outletId || rosterOutlets[0] || employee.outletId;
      if (!actor.allOutlets && !actor.outletIds.includes(outletId)) throw new LateLeaveError(403, 'This shift is outside your outlet access.');
      const id = keyFor(actor.scope, employee.id, input.kind, startsAt, endsAt, input.reason.trim());
      const exception: LateLeaveException = { id, employeeId: employee.id, outletId, date: input.date, endDate: input.endDate || input.date,
        kind: input.kind, startTime: input.startTime, endTime: input.endTime, startsAt, endsAt, reason: input.reason.trim(),
        status: 'APPROVED', approvedBy: actor.uid, approvedAt: new Date().toISOString() };
      const ref = db.collection('attendanceLateExceptions').doc(id);
      await db.runTransaction(async tx => {
        const existing = await tx.get(ref);
        if (existing.exists) {
          if (existing.data()?.status === 'APPROVED') return;
          throw new LateLeaveError(409, 'This permission was revoked. Enter a new approval with a revised reason.');
        }
        tx.set(revisionRef(db, actor, employee.id), { generation: FieldValue.increment(1) }, { merge: true });
        tx.create(ref, { ...exception, scope: actor.scope, ...(actor.tenantId ? { tenantId: actor.tenantId } : {}) });
        tx.create(db.collection('attendanceLateAudit').doc(), { scope: actor.scope, employeeId: employee.id, exceptionId: id, action: 'EXCEPTION_APPROVED', actorUid: actor.uid, reason: exception.reason, createdAt: FieldValue.serverTimestamp() });
      });
      return send(res, 200, clean({ ok: true, summary: await reconcileEmployee(db, actor, employee, state) }));
    }
    if (action === 'revokeException') {
      const id = String(req.body?.exceptionId || '');
      if (!/^[a-f0-9]{64}$/.test(id) || typeof req.body?.reason !== 'string' || req.body.reason.trim().length < 3) throw new LateLeaveError(400, 'Choose a permission and provide a reason.');
      const ref = db.collection('attendanceLateExceptions').doc(id);
      await db.runTransaction(async tx => {
        const snap = await tx.get(ref); const prior = snap.data();
        if (!prior || prior.scope !== actor.scope || prior.employeeId !== employee.id || !actor.allOutlets && !actor.outletIds.includes(prior.outletId)) throw new LateLeaveError(403, 'This permission is outside your access.');
        if (prior.status === 'REVOKED') return;
        tx.set(revisionRef(db, actor, employee.id), { generation: FieldValue.increment(1) }, { merge: true });
        tx.update(ref, { status: 'REVOKED', revokedBy: actor.uid, revokedAt: new Date().toISOString() });
        tx.create(db.collection('attendanceLateAudit').doc(), { scope: actor.scope, employeeId: employee.id, exceptionId: id, action: 'EXCEPTION_REVOKED', actorUid: actor.uid, reason: req.body.reason.trim(), createdAt: FieldValue.serverTimestamp() });
      });
      return send(res, 200, clean({ ok: true, summary: await reconcileEmployee(db, actor, employee, state) }));
    }
    if (action === 'reconcile') {
      if (typeof req.body?.reason !== 'string' || req.body.reason.trim().length < 3) throw new LateLeaveError(400, 'Record the reason for reviewing corrected attendance.');
      return send(res, 200, clean({ summary: await reconcileEmployee(db, actor, employee, state, { adoptRoster: true, reason: req.body.reason.trim() }) }));
    }
    if (action === 'setOverride') {
      const value = req.body?.value;
      if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10000)) throw new LateLeaveError(400, 'Enter a valid absolute leave balance.');
      await reconcileEmployee(db, actor, employee, state, { allowReset: true });
      await db.runTransaction(async tx => {
        const ref = db.collection('crew').doc(employee.id);
        const [profile, deductions] = await Promise.all([tx.get(ref), tx.get(db.collection('attendanceLateEntries').where('scope', '==', actor.scope).where('employeeId', '==', employee.id))]);
        if (!profile.exists || !canAccessEmployee(actor, { ...profile.data(), id: profile.id })) throw new LateLeaveError(403, 'Employee access changed.');
        const baseline = netLeaveDays(deductions.docs.map(doc => doc.data() as any));
        const date = localDate(new Date(), state.timezone);
        tx.set(revisionRef(db, actor, employee.id), { generation: FieldValue.increment(1) }, { merge: true });
        tx.update(ref, value === null ? {
          leaveBalanceOverride: FieldValue.delete(), leaveBalanceOverrideDate: FieldValue.delete(), lateLeaveBaselineDays: FieldValue.delete(),
          lateLeaveBaselineOverrideValue: FieldValue.delete(), lateLeaveBaselineOverrideDate: FieldValue.delete(),
        } : { leaveBalanceOverride: value, leaveBalanceOverrideDate: date, lateLeaveBaselineDays: baseline,
          lateLeaveBaselineOverrideValue: value, lateLeaveBaselineOverrideDate: date });
        tx.create(db.collection('attendanceLateAudit').doc(), { scope: actor.scope, employeeId: employee.id, action: 'BALANCE_RESET', actorUid: actor.uid,
          value, baselineDays: baseline, createdAt: FieldValue.serverTimestamp() });
      });
      return send(res, 200, clean({ ok: true, summary: await reconcileEmployee(db, actor, employee, state) }));
    }
    throw new LateLeaveError(400, 'Unknown attendance policy action.');
  } catch (error: any) {
    if (error instanceof LateLeaveError) return send(res, error.status, { error: error.message });
    if (/Invalid|Enter|Confirm|Choose|leave day|local time/.test(error?.message || '')) return send(res, 400, { error: error.message });
    console.error('Late leave operation failed:', error?.message);
    return send(res, 503, { error: 'Late-leave calculations are unavailable. Existing attendance is preserved; refresh before relying on an adjusted balance.' });
  }
}
