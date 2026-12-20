/** Pure, minute-based policy calculations. No database or attendance writes. */
export const LATE_LEAVE_START_DATE = '2027-01-01';
export type LateLeavePolicy = {
  enabled: boolean;
  coverage: 'ALL' | 'SELECTED';
  employeeIds: string[];
  exemptEmployeeIds: string[];
  effectiveFrom: string;
  minutesPerLeaveDay: number | null;
  graceMinutes: number;
  graceMode: 'EXCESS' | 'FULL';
  confirmed: boolean;
};
export type LateLeavePolicyVersion = LateLeavePolicy & { id: string; changedAt: string; changedBy: string; timezone: string };
export type LateLeaveException = {
  id: string; employeeId: string; outletId: string; date: string;
  kind: 'LATE_ARRIVAL' | 'TEMPORARY_EXIT'; startTime: string; endTime: string; endDate: string;
  startsAt: string; endsAt: string; reason: string; status: 'APPROVED' | 'REVOKED';
  approvedBy: string; approvedAt: string; revokedBy?: string; revokedAt?: string;
};
export type LateLeaveEntry = {
  id: string; employeeId: string; outletId: string; assignmentId: string; date: string;
  scheduledStart: string; scheduledEnd: string; timezone: string; policy: LateLeavePolicyVersion;
  sourceLogId: string; checkInAt: string; lateMinutes: number; waivedMinutes: number;
  deductionMinutes: number; deductionDays: number; revision: number; reviewReason?: string;
};
export type LateLeaveSummary = {
  employeeId: string; configured: boolean; baseBalanceDays: number; availableBalanceDays: number;
  lateMinutes: number; waivedMinutes: number; deductionMinutes: number; totalDeductionDays: number;
  appliedDeductionDays: number; outstandingDeductionDays: number; baselineDeductionDays: number;
  entries: LateLeaveEntry[]; exceptions: LateLeaveException[]; warnings: string[];
};
export const defaultLateLeavePolicy = (): LateLeavePolicy => ({
  enabled: false, coverage: 'ALL', employeeIds: [], exemptEmployeeIds: [], effectiveFrom: LATE_LEAVE_START_DATE,
  minutesPerLeaveDay: null, graceMinutes: 5, graceMode: 'EXCESS', confirmed: false,
});
export function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
export function addDays(date: string, days: number): string {
  if (!validDate(date)) throw new Error('Invalid shift date.');
  return new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
}
export function localDate(instant: Date | string, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(instant));
  return ['year', 'month', 'day'].map(name => parts.find(part => part.type === name)?.value).join('-');
}
/** Convert a roster's local wall-clock time without depending on the browser/server timezone. */
export function zonedInstant(date: string, time: string, timezone: string): string {
  if (!validDate(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Invalid shift time.');
  const target = Date.parse(`${date}T${time}:00Z`);
  let guess = target;
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const wall = (ms: number) => {
    const parts = formatter.formatToParts(new Date(ms));
    const get = (type: string) => parts.find(part => part.type === type)?.value;
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}Z`;
  };
  for (let i = 0; i < 4; i++) guess -= Date.parse(wall(guess)) - target;
  if (Date.parse(wall(guess)) !== target) throw new Error('This local time does not exist; manager review required.');
  for (const offset of [-7200000, -3600000, 3600000, 7200000]) {
    if (Date.parse(wall(guess + offset)) === target) throw new Error('This local time is ambiguous; manager review required.');
  }
  return new Date(guess).toISOString();
}
export function validateLateLeavePolicy(input: any): LateLeavePolicy {
  if (!input || typeof input.enabled !== 'boolean' || !['ALL', 'SELECTED'].includes(input.coverage)
    || !validDate(input.effectiveFrom) || input.effectiveFrom < LATE_LEAVE_START_DATE
    || !Number.isInteger(input.graceMinutes) || input.graceMinutes < 0 || input.graceMinutes > 120
    || !['EXCESS', 'FULL'].includes(input.graceMode)) throw new Error('Enter a valid policy, effective no earlier than 1 January 2027.');
  const ids = (value: unknown) => {
    if (!Array.isArray(value) || value.length > 500 || value.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) throw new Error('Invalid employee selection.');
    return [...new Set(value)] as string[];
  };
  const employeeIds = ids(input.employeeIds); const exemptEmployeeIds = ids(input.exemptEmployeeIds);
  const minutesPerLeaveDay = input.minutesPerLeaveDay === null ? null : Number(input.minutesPerLeaveDay);
  if (minutesPerLeaveDay !== null && (!Number.isInteger(minutesPerLeaveDay) || minutesPerLeaveDay < 60 || minutesPerLeaveDay > 1440)) throw new Error('A leave day must contain 60–1440 working minutes.');
  if (input.enabled && (input.confirmed !== true || minutesPerLeaveDay === null || input.coverage === 'SELECTED' && !employeeIds.length)) throw new Error('Confirm the leave allowance, conversion and selected employees before enabling deductions.');
  return { enabled: input.enabled, coverage: input.coverage, employeeIds, exemptEmployeeIds, effectiveFrom: input.effectiveFrom, minutesPerLeaveDay, graceMinutes: input.graceMinutes, graceMode: input.graceMode, confirmed: input.confirmed === true };
}
export function policyForShift(versions: LateLeavePolicyVersion[], date: string, start: string, employeeId: string): LateLeavePolicyVersion | undefined {
  const applicable = versions.filter(version => Date.parse(version.changedAt) <= Date.parse(start)).sort((a, b) => a.changedAt.localeCompare(b.changedAt));
  const policy = applicable.at(-1);
  if (!policy?.enabled || date < policy.effectiveFrom || date < LATE_LEAVE_START_DATE || !policy.confirmed || !policy.minutesPerLeaveDay
    || policy.exemptEmployeeIds.includes(employeeId) || policy.coverage === 'SELECTED' && !policy.employeeIds.includes(employeeId)) return undefined;
  return policy;
}
export function evaluateLateness(start: string, checkIn: string, policy: LateLeavePolicyVersion, exceptions: LateLeaveException[], assignmentDate: string) {
  const from = Date.parse(start), to = Date.parse(checkIn);
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error('Invalid attendance timestamp.');
  const lateMinutes = Math.max(0, Math.floor((to - from) / 60000));
  const spans = exceptions.filter(e => e.status === 'APPROVED' && e.kind === 'LATE_ARRIVAL' && e.date === assignmentDate)
    .map(e => [Math.max(from, Date.parse(e.startsAt)), Math.min(to, Date.parse(e.endsAt))])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).sort((a, b) => a[0] - b[0]);
  let waivedMs = 0, end = from;
  for (const [a, b] of spans) { waivedMs += Math.max(0, b - Math.max(a, end)); end = Math.max(end, b); }
  const waivedMinutes = Math.min(lateMinutes, Math.floor(waivedMs / 60000));
  const unapproved = lateMinutes - waivedMinutes;
  const deductionMinutes = unapproved <= policy.graceMinutes ? 0 : policy.graceMode === 'EXCESS' ? unapproved - policy.graceMinutes : unapproved;
  return { lateMinutes, waivedMinutes, deductionMinutes, deductionDays: deductionMinutes / policy.minutesPerLeaveDay! };
}
export function netLeaveDays(entries: Pick<LateLeaveEntry, 'deductionDays'>[]) {
  return entries.reduce((sum, entry) => sum + entry.deductionDays, 0);
}
/** Mirrors existing leave accrual, but uses the business date and complete source records. */
export function baseLeaveDays(crew: any, leaves: any[], today: string): number {
  const hasOverride = crew.leaveBalanceOverride !== undefined && crew.leaveBalanceOverride !== null;
  const base = hasOverride ? Number(crew.leaveBalanceOverride) : 0;
  const date = hasOverride ? crew.leaveBalanceOverrideDate || crew.dateOfJoining : crew.dateOfJoining;
  if (!validDate(date)) return 0;
  const last = validDate(crew.dateOfLeaving) && crew.dateOfLeaving < today ? crew.dateOfLeaving : today;
  const elapsed = Math.floor((Date.parse(last + 'T00:00:00Z') - Date.parse(date + 'T00:00:00Z')) / 86400000);
  if (elapsed <= 0) return base;
  const taken = leaves.filter(l => [crew.id, crew.authUid].includes(l.crewId) && l.status === 'APPROVED' && validDate(l.startDate) && validDate(l.endDate) && l.startDate >= date)
    .reduce((sum, l) => sum + Math.max(0, Math.floor((Date.parse(l.endDate + 'T00:00:00Z') - Date.parse(l.startDate + 'T00:00:00Z')) / 86400000) + 1), 0);
  return base + elapsed * (1.5 / 31) - taken;
}
export function adjustedLeaveDays(base: number, deduction: number, baseline: number) {
  const appliedDeductionDays = deduction - baseline;
  return { appliedDeductionDays, availableBalanceDays: Math.max(0, Number((base - appliedDeductionDays).toFixed(2))), outstandingDeductionDays: Math.max(0, appliedDeductionDays - Math.max(0, base)) };
}
