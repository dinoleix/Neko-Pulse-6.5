import { createHash } from 'node:crypto';
import { FieldPath, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { addDays, adjustedLeaveDays, baseLeaveDays, evaluateLateness, localDate, netLeaveDays, policyForShift, zonedInstant, LATE_LEAVE_START_DATE, defaultLateLeavePolicy } from '../../services/lateLeavePolicy.ts';
import type { LateLeaveEntry, LateLeaveException, LateLeavePolicyVersion, LateLeaveSummary } from '../../services/lateLeavePolicy.ts';
import { LateLeaveError } from './access.ts';
import type { Actor } from './access.ts';
export const keyFor = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const scoped = (query: any, actor: Actor) => actor.tenantId ? query.where('tenantId', '==', actor.tenantId) : query;
/** Full pagination. The safety limit fails explicitly instead of returning a partial balance. */
export async function readAll(query: any, limit = 10000, includeSourceTime = false, orderField?: string): Promise<any[]> {
  const rows: any[] = []; let cursor: any;
  for (;;) {
    let page = (orderField ? query.orderBy(orderField) : query).orderBy(FieldPath.documentId()).limit(250);
    if (cursor) page = page.startAfter(cursor);
    const snap = await page.get();
    rows.push(...snap.docs.map((doc: any) => ({ ...doc.data(), id: doc.id, ...(includeSourceTime ? { sourceUpdatedAt: doc.updateTime?.toDate().toISOString() } : {}) })));
    if (rows.length > limit) throw new LateLeaveError(409, 'Attendance history needs a paginated administrative review; no partial balance was returned.');
    if (snap.size < 250) return rows;
    cursor = snap.docs.at(-1);
  }
}
export const policyRef = (db: any, actor: Actor) => db.collection('attendanceLatePolicies').doc(actor.scope);
export async function policyState(db: any, actor: Actor) {
  const versions = await readAll(policyRef(db, actor).collection('versions'), 500) as LateLeavePolicyVersion[];
  versions.sort((a, b) => a.changedAt.localeCompare(b.changedAt));
  const app = actor.tenantId ? db.collection('tenantSettings').doc(actor.tenantId).collection('config').doc('appConfig') : db.collection('settings').doc('appConfig');
  const timezone = (await app.get()).data()?.timezone || 'Asia/Kolkata';
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { throw new LateLeaveError(409, 'The business timezone needs correction.'); }
  return { versions, timezone, configured: versions.length > 0, policy: versions.at(-1) || defaultLateLeavePolicy() };
}
const iso = (value: any) => value?.toDate ? value.toDate().toISOString() : new Date(value).toISOString();
const sameValues = (a: any, b: any) => ['scheduledStart','scheduledEnd','sourceLogId','checkInAt','lateMinutes','waivedMinutes','deductionMinutes','deductionDays','reviewReason'].every(key => (a?.[key] ?? null) === (b?.[key] ?? null));
export const revisionRef = (db: any, actor: Actor, employeeId: string) => db.collection('attendanceLateEmployees').doc(keyFor(actor.scope, employeeId));
export async function writeEntry(db: any, actor: Actor, proposed: LateLeaveEntry, reason: string, expectedRevision?: number, generation = 0) {
  const ref = db.collection('attendanceLateEntries').doc(proposed.id);
  return db.runTransaction(async (tx: any) => {
    const [snap, fence] = await Promise.all([tx.get(ref), tx.get(revisionRef(db, actor, proposed.employeeId))]); const prior = snap.data();
    if ((fence.data()?.generation || 0) !== generation) throw new LateLeaveError(409, 'Permissions changed during calculation. Refresh the adjusted balance.');
    if (prior && prior.scope !== actor.scope) throw new LateLeaveError(403, 'Invalid deduction scope.');
    if (expectedRevision !== undefined && (prior?.revision || 0) !== expectedRevision) throw new LateLeaveError(409, 'The attendance record changed. Refresh and retry.');
    if (prior && sameValues(prior, proposed)) return prior;
    const revision = (prior?.revision || 0) + 1;
    const entry = { ...proposed, scope: actor.scope, ...(actor.tenantId ? { tenantId: actor.tenantId } : {}), revision, updatedAt: FieldValue.serverTimestamp() };
    tx.set(ref, entry);
    tx.create(ref.collection('audit').doc(String(revision)), {
      revision, actorUid: actor.uid, reason, previousMinutes: prior?.deductionMinutes || 0, currentMinutes: proposed.deductionMinutes,
      deltaMinutes: proposed.deductionMinutes - (prior?.deductionMinutes || 0), deltaDays: proposed.deductionDays - (prior?.deductionDays || 0),
      action: !prior ? 'ASSESSED' : proposed.deductionMinutes < prior.deductionMinutes ? 'RESTORED' : 'REVISED',
      sourceLogId: proposed.sourceLogId, createdAt: FieldValue.serverTimestamp(),
    });
    return entry;
  });
}
export async function reconcileEmployee(db: any, actor: Actor, employee: any, state: Awaited<ReturnType<typeof policyState>>, correction?: { reason?: string; adoptRoster?: boolean; allowReset?: boolean }, now = new Date()): Promise<LateLeaveSummary> {
  const ids = [...new Set([employee.id, employee.authUid].filter(Boolean))] as string[];
  const today = localDate(now, state.timezone);
  const fence = await revisionRef(db, actor, employee.id).get();
  const generation = fence.data()?.generation || 0;
  const [stored, exceptions] = await Promise.all([
    readAll(db.collection('attendanceLateEntries').where('scope', '==', actor.scope).where('employeeId', '==', employee.id)),
    readAll(db.collection('attendanceLateExceptions').where('scope', '==', actor.scope).where('employeeId', '==', employee.id)),
  ]);
  const warnings: string[] = [];
  const byId = new Map<string, LateLeaveEntry>(stored.map(row => [row.id, row]));
  const activeVersions = state.versions.filter(version => version.enabled);
  if (today >= LATE_LEAVE_START_DATE && activeVersions.length) {
    const firstDate = activeVersions.reduce((min, row) => row.effectiveFrom < min ? row.effectiveFrom : min, activeVersions[0].effectiveFrom);
    const earliest = Timestamp.fromDate(new Date(zonedInstant(addDays(firstDate, -1), '00:00', state.timezone)));
    const [logPages, assignmentPages] = await Promise.all([
      Promise.all(ids.map(id => readAll(scoped(db.collection('attendanceLogs').where('crewId', '==', id).where('timestamp', '>=', earliest), actor), 10000, false, 'timestamp'))),
      Promise.all(ids.map(id => readAll(scoped(db.collection('shiftAssignments').where('crewId', '==', id).where('date', '>=', firstDate), actor), 10000, true, 'date'))),
    ]);
    const logs = [...new Map(logPages.flat().filter(log => log.type === 'CHECK_IN').map(log => [log.id, log])).values()]
      .map(log => ({ ...log, instant: iso(log.timestamp) })).filter(log => Date.parse(log.instant) <= now.getTime()).sort((a,b) => a.instant.localeCompare(b.instant));
    const assignments = [...new Map(assignmentPages.flat().map(row => [row.id, row])).values()];
    // UID/doc-ID aliases describing the same roster slot are one shift, never two penalties.
    const slots = new Map<string, any>();
    const ambiguousDates = new Set<string>();
    for (const assignment of assignments) {
      if (assignment.isDayOff || !assignment.startTime || assignment.date > today || employee.dateOfLeaving && assignment.date > employee.dateOfLeaving) continue;
      try {
        const start = zonedInstant(assignment.date, assignment.startTime, state.timezone);
        const endDate = assignment.endTime && assignment.endTime <= assignment.startTime ? addDays(assignment.date, 1) : assignment.date;
        const end = assignment.endTime ? zonedInstant(endDate, assignment.endTime, state.timezone) : new Date(Date.parse(start) + 16 * 3600000).toISOString();
        const key = assignment.date;
        if (slots.has(key) && slots.get(key).start !== start) ambiguousDates.add(key);
        if (!slots.has(key) || assignment.crewId === employee.id) slots.set(key, { ...assignment, start, end });
      } catch (error: any) { warnings.push(`${assignment.date}: ${error.message}`); }
    }
    for (const date of ambiguousDates) { slots.delete(date); warnings.push(`${date}: multiple scheduled starts need manager review; no new deduction applied.`); }
    const sorted = [...slots.values()].sort((a,b) => a.start.localeCompare(b.start));
    const used = new Set<string>();
    const processed = new Set<string>();
    for (let index = 0; index < sorted.length; index++) {
      const assignment = sorted[index];
      const entryId = keyFor(actor.scope, employee.id, assignment.date);
      const prior = byId.get(entryId);
      processed.add(entryId);
      const policy = prior?.policy || policyForShift(state.versions, assignment.date, assignment.start, employee.id);
      if (!policy) continue;
      const start = prior && !correction?.adoptRoster ? prior.scheduledStart : assignment.start;
      const end = prior && !correction?.adoptRoster ? prior.scheduledEnd : assignment.end;
      const next = sorted[index + 1]?.start;
      const previous = sorted[index - 1]?.start;
      const lower = Math.max(Date.parse(start) - 6 * 3600000, previous ? (Date.parse(previous) + Date.parse(start)) / 2 : -Infinity);
      const upper = Math.min(Date.parse(end), next ? (Date.parse(start) + Date.parse(next)) / 2 : Infinity);
      const candidates = logs.filter(log => log.outletId === (prior?.outletId || assignment.outletId) && !used.has(log.id) && Date.parse(log.instant) >= lower && Date.parse(log.instant) < upper);
      const checkIn = candidates[0];
      candidates.forEach(log => used.add(log.id));
      if (!checkIn && !prior) continue;
      if (!prior && checkIn && assignment.sourceUpdatedAt && Date.parse(assignment.sourceUpdatedAt) > Date.parse(checkIn.instant) && !correction?.adoptRoster) { warnings.push(`${assignment.date}: roster was edited after check-in; manager review required before deducting.`); continue; }
      if (prior?.sourceLogId && !logs.some(log => log.id === prior.sourceLogId) && !correction?.adoptRoster) { warnings.push(`${assignment.date}: original check-in removed; deduction retained for manager review.`); continue; }
      if (prior && !checkIn && !correction?.adoptRoster) { warnings.push(`${assignment.date}: check-in missing; existing deduction awaits manager review.`); continue; }
      if (prior && prior.scheduledStart !== assignment.start && !correction?.adoptRoster) warnings.push(`${assignment.date}: roster changed; original scheduled start retained until manager review.`);
      const values = checkIn ? evaluateLateness(start, checkIn.instant, policy, (exceptions as LateLeaveException[]).filter(row => row.outletId === (prior?.outletId || assignment.outletId)), assignment.date)
        : { lateMinutes: 0, waivedMinutes: 0, deductionMinutes: 0, deductionDays: 0 };
      const proposed: LateLeaveEntry = { id: entryId, employeeId: employee.id, outletId: prior?.outletId || assignment.outletId,
        assignmentId: assignment.id, date: assignment.date, scheduledStart: start, scheduledEnd: end,
        timezone: prior?.timezone || state.timezone, policy, sourceLogId: checkIn?.id || '', checkInAt: checkIn?.instant || '', ...values, revision: prior?.revision || 0 };
      // Concurrent summaries/approvals cannot overwrite a more recent calculation.
      const saved = await writeEntry(db, actor, proposed, correction?.reason || 'Attendance/approved-permission reconciliation', prior?.revision || 0, generation);
      byId.set(entryId, saved);
    }
    for (const prior of stored as LateLeaveEntry[]) {
      if (processed.has(prior.id) || prior.date > today) continue;
      if (correction?.adoptRoster && !ambiguousDates.has(prior.date)) {
        if (!actor.allOutlets && !actor.outletIds.includes(prior.outletId)) throw new LateLeaveError(403, 'A corrected shift is outside your outlet access.');
        const revised = { ...prior, lateMinutes: 0, waivedMinutes: 0, deductionMinutes: 0, deductionDays: 0, reviewReason: 'Manager confirmed removed/off-day roster' };
        byId.set(prior.id, await writeEntry(db, actor, revised, correction.reason || 'Roster correction', prior.revision, generation));
      } else warnings.push(`${prior.date}: the original roster is missing or ambiguous; existing deduction awaits manager review.`);
    }
    if (logs.some(log => !used.has(log.id) && localDate(log.instant, state.timezone) >= firstDate)) warnings.push('Some check-ins have no unambiguous working roster; they were not deducted.');
  }
  if (((await revisionRef(db, actor, employee.id).get()).data()?.generation || 0) !== generation) throw new LateLeaveError(409, 'Permissions changed during calculation. Refresh the adjusted balance.');
  const entries = [...byId.values()].sort((a,b) => b.date.localeCompare(a.date));
  const leavePages = await Promise.all(ids.map(id => readAll(scoped(db.collection('leaveRequests').where('crewId', '==', id), actor))));
  const leaves = [...new Map(leavePages.flat().map(row => [row.id, row])).values()];
  // Re-read the employee: a concurrent absolute-balance reset must use its recorded ledger baseline.
  const latest = (await db.collection('crew').doc(employee.id).get()).data() || employee;
  const current = { ...latest, id: employee.id };
  const base = baseLeaveDays(current, leaves, today);
  const deduction = netLeaveDays(entries);
  const hasOverride = current.leaveBalanceOverride !== undefined && current.leaveBalanceOverride !== null;
  let baseline = 0;
  if (hasOverride && Number.isFinite(current.lateLeaveBaselineDays)
    && current.lateLeaveBaselineOverrideValue === current.leaveBalanceOverride
    && current.lateLeaveBaselineOverrideDate === current.leaveBalanceOverrideDate) baseline = current.lateLeaveBaselineDays;
  else if (hasOverride && current.leaveBalanceOverrideDate >= LATE_LEAVE_START_DATE && entries.length && !correction?.allowReset) {
    throw new LateLeaveError(409, 'This manual leave reset needs review. Re-save the absolute balance through the late-leave panel before using the adjusted balance.');
  }
  return { employeeId: employee.id, configured: state.configured, baseBalanceDays: Number(base.toFixed(2)),
    ...adjustedLeaveDays(base, deduction, baseline), totalDeductionDays: deduction, baselineDeductionDays: baseline,
    lateMinutes: entries.reduce((sum,row) => sum + row.lateMinutes, 0), waivedMinutes: entries.reduce((sum,row) => sum + row.waivedMinutes, 0),
    deductionMinutes: entries.reduce((sum,row) => sum + row.deductionMinutes, 0), entries, exceptions: exceptions as LateLeaveException[], warnings };
}
