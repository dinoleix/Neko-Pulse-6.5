import assert from 'node:assert/strict';
import { test, before, beforeEach, after, mock } from 'node:test';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { loadLateLeave } from './lateLeaveTestLoader.mjs';
const projectId = 'demo-neko-pulse-late-leave';
if (process.env.GCLOUD_PROJECT !== projectId || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) throw new Error('Tests refuse every non-demo/non-local Firestore target.');
const app = initializeApp({ projectId });
const db = getFirestore(app);
const handler = loadLateLeave('api/late-leave.ts').default;
const engine = loadLateLeave('server/lateLeave/reconcile.ts');
const access = loadLateLeave('server/lateLeave/access.ts');
const initial = { enabled: true, coverage: 'ALL', employeeIds: [], exemptEmployeeIds: [], effectiveFrom: '2027-01-01', minutesPerLeaveDay: 480, graceMinutes: 0, graceMode: 'EXCESS', confirmed: true, changedAt: '2026-12-20T00:00:00.000Z', changedBy: 'owner', timezone: 'Asia/Kolkata' };
let clock;
before(() => {
  clock=mock.timers; clock.enable({apis:['Date'],now:Date.parse('2027-01-10T12:00:00Z')});
  mock.method(getAuth(app),'verifyIdToken',async(token,revoked)=>{ assert.equal(revoked,true); return { uid: token }; });
});
after(async()=>{mock.restoreAll(); clock.reset();await deleteApp(app);});
async function call(action,body={},uid='owner') {
  const req={method:'POST',headers:{...(uid?{authorization:`Bearer ${uid}`}:{})},body:{action,...body}};
  let status=200, result;
  const res={setHeader(){},status(value){status=value;return this;},json(value){result=value;return this;}};
  await handler(req,res); return {status,body:result};
}
async function shift(date='2027-01-02',id='shift-a',extra={}) {
  await db.collection('shiftAssignments').doc(id).set({crewId:'alice',outletId:'A',date,startTime:'10:00',endTime:'19:00',...extra});
}
async function checkIn(date='2027-01-02',time='12:00',id='in-a',extra={}) {
  await db.collection('attendanceLogs').doc(id).set({crewId:'crew-a',outletId:'A',type:'CHECK_IN',method:'QR_SCAN',timestamp:Timestamp.fromDate(new Date(`${date}T${time}:00+05:30`)),...extra});
}
async function summary(uid='owner',id='alice') { const result=await call('summary',{employeeId:id},uid);assert.equal(result.status,200,JSON.stringify(result.body));return result.body.summary; }
const permission=(extra={})=>({kind:'LATE_ARRIVAL',date:'2027-01-02',startTime:'10:00',endTime:'12:00',endDate:'2027-01-02',reason:'Manager authorised delayed arrival',...extra});
beforeEach(async()=>{
  process.env.TENANT_MODE='disabled'; delete process.env.LEGACY_TENANT_ID;
  clock.setTime(Date.parse('2027-01-10T12:00:00Z'));
  const cleared=await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${projectId}/databases/(default)/documents`,{method:'DELETE'});assert.equal(cleared.status,200);
  await db.collection('settings').doc('appConfig').set({timezone:'Asia/Kolkata'});
  await db.collection('settings').doc('accessConfig').set({ATTENDANCE:['Store Manager'],EMPLOYEE:['People Manager']});
  await db.collection('managers').doc('owner').set({role:'Owner',outletId:'A',active:true});
  await db.collection('managers').doc('manager-a').set({role:'Store Manager',outletId:'A',active:true});
  await db.collection('managers').doc('manager-b').set({role:'Store Manager',outletId:'B',active:true});
  await db.collection('crew').doc('alice').set({authUid:'crew-a',crewName:'Synthetic Alice',outletId:'A',dateOfJoining:'2026-12-01',active:true});
  await db.collection('crew').doc('bob').set({authUid:'crew-b',crewName:'Synthetic Bob',outletId:'B',dateOfJoining:'2026-12-01',active:true});
  await db.collection('attendanceLatePolicies').doc('legacy').collection('versions').doc('initial').set(initial);
  await shift(); await checkIn();
});
test('first check-in is assessed once across UID aliases, repeated scans and repeated reads',async()=>{
  await shift('2027-01-02','alias',{crewId:'crew-a'}); await checkIn('2027-01-02','15:00','reentry');
  const first=await summary();const second=await summary();
  assert.equal(first.entries.length,1);assert.equal(first.deductionMinutes,120);assert.equal(first.totalDeductionDays,0.25);
  assert.equal(second.totalDeductionDays,first.totalDeductionDays);
  const audit=await db.collection('attendanceLateEntries').doc(first.entries[0].id).collection('audit').get();assert.equal(audit.size,1);
});
test('approval eight days later restores leave once, with an immutable negative audit delta',async()=>{
  const before=await summary();
  const approved=await call('approveException',{employeeId:'alice',exception:permission()},'manager-a');
  assert.equal(approved.status,200,JSON.stringify(approved.body));assert.equal(approved.body.summary.totalDeductionDays,0);
  const retried=await call('approveException',{employeeId:'alice',exception:permission()},'manager-a');assert.equal(retried.status,200);
  const after=await summary();assert.equal(after.deductionMinutes,0);
  const audit=await db.collection('attendanceLateEntries').doc(before.entries[0].id).collection('audit').orderBy('revision').get();
  assert.equal(audit.size,2);assert.equal(audit.docs[1].data().action,'RESTORED');assert.equal(audit.docs[1].data().deltaDays,-0.25);
  assert.equal((await db.collection('attendanceLateExceptions').get()).size,1);
  assert.equal((await db.collection('attendanceLogs').doc('in-a').get()).data().timestamp.toDate().toISOString(),'2027-01-02T06:30:00.000Z');
});
test('approval in advance prevents the later deduction',async()=>{
  const future=permission({date:'2027-01-12',endDate:'2027-01-12'});
  assert.equal((await call('approveException',{employeeId:'alice',exception:future},'manager-a')).status,200);
  await shift('2027-01-12','future'); await checkIn('2027-01-12','12:00','future-in');
  clock.setTime(Date.parse('2027-01-13T12:00:00Z'));
  const result=await summary(); const row=result.entries.find(row=>row.date==='2027-01-12');assert.equal(row.waivedMinutes,120);assert.equal(row.deductionDays,0);
});
test('partial and overlapping approvals waive only the union; revocation reapplies exactly once',async()=>{
  let result=await call('approveException',{employeeId:'alice',exception:permission({endTime:'11:00'})});assert.equal(result.status,200);
  result=await call('approveException',{employeeId:'alice',exception:permission({startTime:'10:30',endTime:'11:30',reason:'Additional permission'})});assert.equal(result.body.summary.deductionMinutes,30);
  const toRevoke=result.body.summary.exceptions.find(item=>item.reason==='Additional permission');
  result=await call('revokeException',{employeeId:'alice',exceptionId:toRevoke.id,reason:'Permission withdrawn'});assert.equal(result.body.summary.deductionMinutes,60);
  const again=await call('revokeException',{employeeId:'alice',exceptionId:toRevoke.id,reason:'Retry'});assert.equal(again.body.summary.deductionMinutes,60);
});
test('temporary outing is retained as permission history and does not waive initial lateness',async()=>{
  const result=await call('approveException',{employeeId:'alice',exception:permission({kind:'TEMPORARY_EXIT'})});assert.equal(result.status,200);
  assert.equal(result.body.summary.deductionMinutes,120);assert.equal(result.body.summary.exceptions[0].kind,'TEMPORARY_EXIT');
});
test('global pause excludes future shifts and retains earlier deductions',async()=>{
  await db.collection('attendanceLatePolicies').doc('legacy').collection('versions').doc('paused').set({...initial,enabled:false,changedAt:'2027-01-05T00:00:00Z'});
  await shift('2027-01-06','paused-shift');await checkIn('2027-01-06','12:00','paused-in');
  const result=await summary();assert.equal(result.totalDeductionDays,0.25);assert.equal(result.entries.length,1);
});
test('no automatic penalty before 2027, without a roster, or for a day off',async()=>{
  await db.collection('shiftAssignments').doc('shift-a').delete();
  await shift('2026-12-31','old');await checkIn('2026-12-31','12:00','old-in');
  await shift('2027-01-03','off',{isDayOff:true});await checkIn('2027-01-03','12:00','off-in');
  const result=await summary();assert.equal(result.deductionMinutes,0);assert.equal(result.entries.length,0);assert.ok(result.warnings.length);
});
test('overnight shift uses the scheduled business date and counts its first check-in only',async()=>{
  await db.collection('shiftAssignments').doc('shift-a').delete(); await db.collection('attendanceLogs').doc('in-a').delete();
  await shift('2027-01-02','night',{startTime:'23:00',endTime:'07:00'});await checkIn('2027-01-03','01:00','night-in');
  const result=await summary();assert.equal(result.entries[0].date,'2027-01-02');assert.equal(result.deductionMinutes,120);
});
test('roster changes require explicit review and original schedule is retained until then',async()=>{
  await summary();await db.collection('shiftAssignments').doc('shift-a').update({startTime:'11:00'});
  let result=await summary();assert.equal(result.deductionMinutes,120);assert.ok(result.warnings.some(w=>w.includes('roster changed')));
  const corrected=await call('reconcile',{employeeId:'alice',reason:'Owner corrected the published start'});assert.equal(corrected.status,200);assert.equal(corrected.body.summary.deductionMinutes,60);
});
test('deleted original check-in stays flagged until manager review reverses it',async()=>{
  await summary();await db.collection('attendanceLogs').doc('in-a').delete();
  let result=await summary();assert.equal(result.deductionMinutes,120);assert.ok(result.warnings.some(w=>w.includes('removed')));
  const corrected=await call('reconcile',{employeeId:'alice',reason:'Invalid attendance removed after review'});assert.equal(corrected.status,200);assert.equal(corrected.body.summary.deductionMinutes,0);
});
test('absolute reset includes earlier deductions; a later waiver still restores leave',async()=>{
  await summary();let result=await call('setOverride',{employeeId:'alice',value:5});assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.summary.availableBalanceDays,5);
  result=await call('approveException',{employeeId:'alice',exception:permission()});assert.equal(result.body.summary.availableBalanceDays,5.25);
  assert.equal((await summary()).availableBalanceDays,5.25);
});
test('legacy absolute reset after launch fails visibly until its baseline is reviewed',async()=>{
  await summary();await db.collection('crew').doc('alice').update({leaveBalanceOverride:5,leaveBalanceOverrideDate:'2027-01-05'});
  assert.equal((await call('summary',{employeeId:'alice'})).status,409);
  const reset=await call('setOverride',{employeeId:'alice',value:5});assert.equal(reset.status,200);assert.equal(reset.body.summary.availableBalanceDays,5);
});
test('crew cannot approve themselves, see others, or configure policy; managers cannot cross outlets',async()=>{
  assert.equal((await call('summary',{employeeId:'alice'},'crew-a')).status,200);
  assert.equal((await call('summary',{employeeId:'bob'},'crew-a')).status,403);
  assert.equal((await call('approveException',{employeeId:'alice',exception:permission()},'crew-a')).status,403);
  assert.equal((await call('savePolicy',{policy:initial,requestId:'blocked'},'crew-a')).status,403);
  assert.equal((await call('summary',{employeeId:'bob'},'manager-a')).status,403);
  assert.equal((await call('approveException',{employeeId:'alice',exception:permission()},'manager-b')).status,403);
  await db.collection('crew').doc('manager-person').set({authUid:'manager-a',outletId:'A',dateOfJoining:'2026-12-01'});
  assert.equal((await call('approveException',{employeeId:'manager-person',exception:permission()},'manager-a')).status,403);
});
test('tenant-scoped summaries refuse another tenant and a forged membership context',async()=>{
  process.env.TENANT_MODE='enabled';
  await db.collection('crew').doc('alice').update({tenantId:'tenant-a'});
  await db.collection('tenantMemberships').doc('tenant-a_owner').set({uid:'owner',tenantId:'tenant-a',personType:'OWNER',active:true,outletIds:[]});
  assert.equal((await call('summary',{employeeId:'bob',tenantId:'tenant-a'})).status,403);
  assert.equal((await call('summary',{employeeId:'alice',tenantId:'tenant-b'})).status,403);
});
test('generation fencing prevents stale approval snapshots from re-deducting restored leave',async()=>{
  const initialSummary=await summary();const entry=initialSummary.entries[0];
  await call('approveException',{employeeId:'alice',exception:permission()});
  const actor=await access.resolveActor({headers:{authorization:'Bearer owner'},body:{}},db);
  await assert.rejects(engine.writeEntry(db,actor,entry,'stale read',2,0),/Permissions changed/);
  assert.equal((await summary()).deductionMinutes,0);
});
test('complete leave history is used rather than the twenty visible recent leave requests',async()=>{
  for(let i=1;i<=25;i++) await db.collection('leaveRequests').doc(`leave-${i}`).set({crewId:'alice',status:'APPROVED',startDate:'2026-12-02',endDate:'2026-12-02'});
  const result=await summary();assert.ok(result.baseBalanceDays<0);assert.equal(result.availableBalanceDays,0);
});
test('policy save is owner-only, idempotent and preserves the disabled default until configured',async()=>{
  const policy={...initial,enabled:false,minutesPerLeaveDay:null,confirmed:false};
  assert.equal((await call('savePolicy',{policy,requestId:'new-version'},'manager-a')).status,403);
  assert.equal((await call('savePolicy',{policy,requestId:'new-version'})).status,200);
  assert.equal((await call('savePolicy',{policy,requestId:'new-version'})).status,200);
  assert.equal((await db.collection('attendanceLatePolicies').doc('legacy').collection('versions').get()).size,2);
});
test('unauthenticated requests are refused',async()=>{assert.equal((await call('summary',{employeeId:'alice'},'')).status,401);});
