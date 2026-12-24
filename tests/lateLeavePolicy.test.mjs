import assert from 'node:assert/strict';
import test from 'node:test';
import { loadLateLeave } from './lateLeaveTestLoader.mjs';
const p = loadLateLeave('services/lateLeavePolicy.ts');
const version = (overrides = {}) => ({ ...p.defaultLateLeavePolicy(), enabled: true, confirmed: true, minutesPerLeaveDay: 480, graceMinutes: 0, id: 'initial', changedAt: '2026-12-20T00:00:00Z', changedBy: 'owner', timezone: 'Asia/Kolkata', ...overrides });
const exception = (from, to, extra = {}) => ({ status: 'APPROVED', kind: 'LATE_ARRIVAL', date: '2027-01-02', startsAt: `2027-01-02T${from}:00+05:30`, endsAt: `2027-01-02T${to}:00+05:30`, ...extra });
const evaluate = (exceptions = [], policy = version()) => p.evaluateLateness('2027-01-02T10:00:00+05:30', '2027-01-02T12:00:00+05:30', policy, exceptions, '2027-01-02');
test('safe default is disabled with no assumed working-day conversion', () => {
  assert.equal(p.defaultLateLeavePolicy().enabled, false); assert.equal(p.defaultLateLeavePolicy().minutesPerLeaveDay, null);
  assert.throws(() => p.validateLateLeavePolicy({ ...p.defaultLateLeavePolicy(), enabled: true, confirmed: true }));
  assert.throws(() => p.validateLateLeavePolicy({ ...version(), effectiveFrom: '2026-12-31' }));
  assert.throws(() => p.validateLateLeavePolicy({ ...version(), confirmed: 'yes' }));
});
test('two hours equals exactly a quarter of an eight-hour leave day', () => {
  assert.equal(evaluate().deductionMinutes, 120); assert.equal(evaluate().deductionDays, 0.25);
});
test('full permission before or after attendance restores the entire approved interval', () => {
  assert.equal(evaluate([exception('10:00', '12:00')]).deductionMinutes, 0);
});
test('partial, overlapping, duplicate and disjoint approvals are counted as an interval union', () => {
  assert.equal(evaluate([exception('10:00', '11:30')]).deductionMinutes, 30);
  assert.equal(evaluate([exception('10:00','11:00'),exception('10:30','11:30'),exception('10:00','11:00')]).waivedMinutes, 90);
  assert.equal(evaluate([exception('10:00','10:15'),exception('11:00','11:15')]).waivedMinutes, 30);
});
test('temporary outings, revoked approvals, other dates and nonoverlapping permissions do not waive lateness', () => {
  assert.equal(evaluate([exception('10:00','12:00',{kind:'TEMPORARY_EXIT'}),exception('10:00','12:00',{status:'REVOKED'}),exception('10:00','12:00',{date:'2027-01-03'}),exception('13:00','14:00')]).deductionMinutes,120);
});
test('grace is configurable and applied once after approved minutes are removed', () => {
  assert.equal(evaluate([],version({graceMinutes:5,graceMode:'EXCESS'})).deductionMinutes,115);
  assert.equal(evaluate([],version({graceMinutes:5,graceMode:'FULL'})).deductionMinutes,120);
  assert.equal(evaluate([exception('10:00','11:55')],version({graceMinutes:5})).deductionMinutes,0);
});
test('effective date, selected employees, exemptions and pause/re-enable preserve historical policy', () => {
  assert.equal(p.policyForShift([version()], '2026-12-31', '2026-12-31T10:00:00+05:30','alice'),undefined);
  assert.equal(p.policyForShift([version({coverage:'SELECTED',employeeIds:['bob']})], '2027-01-02','2027-01-02T10:00:00+05:30','alice'),undefined);
  assert.equal(p.policyForShift([version({exemptEmployeeIds:['alice']})], '2027-01-02','2027-01-02T10:00:00+05:30','alice'),undefined);
  const history=[version(),version({id:'paused',enabled:false,changedAt:'2027-01-05T00:00:00Z'}),version({id:'resumed',changedAt:'2027-01-08T00:00:00Z'})];
  assert.equal(p.policyForShift(history,'2027-01-02','2027-01-02T10:00:00+05:30','alice').id,'initial');
  assert.equal(p.policyForShift(history,'2027-01-06','2027-01-06T10:00:00+05:30','alice'),undefined);
  assert.equal(p.policyForShift(history,'2027-01-09','2027-01-09T10:00:00+05:30','alice').id,'resumed');
});
test('time conversion handles India, overnight dates and rejects nonexistent or ambiguous DST wall times', () => {
  assert.equal(p.zonedInstant('2027-01-01','00:00','Asia/Kolkata'),'2026-12-31T18:30:00.000Z');
  assert.equal(p.localDate('2026-12-31T19:00:00Z','Asia/Kolkata'),'2027-01-01');
  assert.equal(p.addDays('2027-01-31',1),'2027-02-01');
  assert.throws(() => p.zonedInstant('2027-03-28','02:30','Europe/Paris'),/does not exist/);
  assert.throws(() => p.zonedInstant('2027-10-31','02:30','Europe/Paris'),/ambiguous/);
});
test('minute precision is preserved across entries and zero-balance debt carries into future accrual', () => {
  const total=p.netLeaveDays(Array.from({length:48},()=>({deductionDays:10/480})));
  assert.ok(Math.abs(total-1)<1e-12);
  assert.equal(p.adjustedLeaveDays(0.1,0.25,0).availableBalanceDays,-0.15);
  assert.equal(p.adjustedLeaveDays(-2,0.25,0).availableBalanceDays,-2.25);
  assert.ok(Math.abs(p.adjustedLeaveDays(0.1,0.25,0).outstandingDeductionDays-0.15)<1e-10);
  assert.equal(p.adjustedLeaveDays(1,0.25,0).availableBalanceDays,0.75);
});
test('approved leave can exceed the balance and later accrual offsets the deficit', () => {
  const crew={id:'a',authUid:'uid-a',dateOfJoining:'2027-01-01',leaveBalanceOverride:1,leaveBalanceOverrideDate:'2027-02-01'};
  const leave={crewId:'uid-a',status:'APPROVED',startDate:'2027-02-01',endDate:'2027-02-03'};
  assert.equal(p.baseLeaveDays(crew,[leave],'2027-02-01'),-2);
  assert.equal(p.baseLeaveDays(crew,[{...leave,status:'PENDING'}],'2027-02-01'),1);
  assert.equal(p.baseLeaveDays(crew,[leave],'2027-03-04'),-0.5);
  assert.equal(p.baseLeaveDays(crew,[leave],'2027-04-04'),1);
});
test('absolute reset baselines permit a later waiver to restore leave once', () => {
  assert.equal(p.adjustedLeaveDays(5,0.25,0.25).availableBalanceDays,5);
  assert.equal(p.adjustedLeaveDays(5,0,0.25).availableBalanceDays,5.25);
});
test('base accrual honours approved leaves, reset dates and leaving date', () => {
  const crew={id:'a',authUid:'uid-a',dateOfJoining:'2027-01-01'};
  assert.equal(p.baseLeaveDays(crew,[],'2027-02-01'),1.5);
  assert.equal(p.baseLeaveDays(crew,[{crewId:'uid-a',status:'APPROVED',startDate:'2027-01-02',endDate:'2027-01-02'}],'2027-02-01'),0.5);
  assert.equal(p.baseLeaveDays({...crew,dateOfLeaving:'2027-02-01'},[],'2027-03-01'),1.5);
  assert.equal(p.baseLeaveDays({...crew,leaveBalanceOverride:5,leaveBalanceOverrideDate:'2027-02-01'},[],'2027-02-01'),5);
});
