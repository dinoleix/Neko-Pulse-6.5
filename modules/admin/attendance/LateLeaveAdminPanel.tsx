import React, { useEffect, useState } from 'react';
import type { CrewMember } from '../../../types';
import { lateLeaveService } from '../../../services/lateLeaveService';
import { defaultLateLeavePolicy, LATE_LEAVE_START_DATE } from '../../../services/lateLeavePolicy';
import type { LateLeavePolicy, LateLeaveSummary } from '../../../services/lateLeavePolicy';
import { Button, Card } from '../../../components/SharedComponents';

type Props = { crew: CrewMember[]; onChanged: () => void };
const inputClass = 'mt-1 w-full rounded-xl border border-slate-200 bg-white p-3 text-sm';
export const LateLeaveAdminPanel: React.FC<Props> = ({ crew, onChanged }) => {
  const [policy, setPolicy] = useState<LateLeavePolicy>(defaultLateLeavePolicy);
  const [canConfigure, setCanConfigure] = useState(false);
  const [canApprove, setCanApprove] = useState(false);
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [employeeId, setEmployeeId] = useState('');
  const [summary, setSummary] = useState<LateLeaveSummary | null>(null);
  const [audit, setAudit] = useState<Array<{ revision: number; action: string; deltaMinutes: number; deltaDays: number; reason: string; actorUid: string; createdAt: string }>>([]);
  const [busy, setBusy] = useState(false); const [notice, setNotice] = useState(''); const [error, setError] = useState('');
  const [form, setForm] = useState({ kind: 'LATE_ARRIVAL' as 'LATE_ARRIVAL' | 'TEMPORARY_EXIT', date: LATE_LEAVE_START_DATE, startTime: '10:00', endTime: '12:00', endDate: LATE_LEAVE_START_DATE, reason: '' });
  const load = async () => {
    try { const state = await lateLeaveService.state(); setPolicy(state.policy); setCanConfigure(state.canConfigure); setCanApprove(state.canApprove); setTimezone(state.timezone); }
    catch (e: any) { setError(e.message); }
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    let cancelled = false; setSummary(null); setAudit([]);
    if (employeeId) void lateLeaveService.summary(employeeId).then(value => { if (!cancelled) setSummary(value); }).catch(e => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [employeeId]);
  const act = async (operation: () => Promise<any>, message: string) => {
    setBusy(true); setError(''); setNotice('');
    try { const response = await operation(); if (response?.summary) setSummary(response.summary); setNotice(message); onChanged(); }
    catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  const toggle = (id: string, field: 'employeeIds' | 'exemptEmployeeIds') => setPolicy(current => ({ ...current, [field]: current[field].includes(id) ? current[field].filter(value => value !== id) : [...current[field], id] }));
  const resetBalance = () => {
    const text = window.prompt('New absolute available leave balance in days. Existing late deductions will be included in this reset; later manager waivers can still restore leave.');
    if (text === null) return;
    const value = Number(text);
    if (!text.trim() || !Number.isFinite(value) || value < 0) { setError('Enter a non-negative number of leave days.'); return; }
    void act(() => lateLeaveService.setOverride(employeeId, value), 'Absolute leave balance reset with its deduction baseline recorded.');
  };
  return <div className="space-y-6">
    <Card title="Late minutes → leave">
      <p className="text-sm text-slate-600 mb-4">Applies from 1 January 2027 at the earliest, using {timezone}. Policy changes apply to future scheduled shifts. Pausing stops new deductions and retains earlier entries. Only unapproved lateness counts.</p>
      {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700 mb-4">{error}</p>}
      {notice && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-sm text-emerald-800 mb-4">{notice}</p>}
      <fieldset disabled={!canConfigure || busy} className="space-y-4 disabled:opacity-70">
        <label className="flex gap-3 font-bold"><input type="checkbox" checked={policy.enabled} onChange={event => setPolicy({ ...policy, enabled: event.target.checked })}/>Enable late-minute leave deductions</label>
        <div className="grid md:grid-cols-3 gap-4">
          <label className="text-sm">Earliest effective date<input className={inputClass} type="date" min={LATE_LEAVE_START_DATE} value={policy.effectiveFrom} onChange={e => setPolicy({ ...policy, effectiveFrom: e.target.value })}/></label>
          <label className="text-sm">Working minutes per leave day<input className={inputClass} type="number" min="60" max="1440" placeholder="Confirm your policy, e.g. 480" value={policy.minutesPerLeaveDay ?? ''} onChange={e => setPolicy({ ...policy, minutesPerLeaveDay: e.target.value ? Number(e.target.value) : null })}/></label>
          <label className="text-sm">Grace minutes<input className={inputClass} type="number" min="0" max="120" value={policy.graceMinutes} onChange={e => setPolicy({ ...policy, graceMinutes: Number(e.target.value) })}/></label>
          <label className="text-sm">Grace calculation<select className={inputClass} value={policy.graceMode} onChange={e => setPolicy({ ...policy, graceMode: e.target.value as any })}><option value="EXCESS">Deduct minutes beyond the grace period</option><option value="FULL">Deduct all unapproved minutes once grace is exceeded</option></select></label>
          <label className="text-sm">Employees covered<select className={inputClass} value={policy.coverage} onChange={e => setPolicy({ ...policy, coverage: e.target.value as any })}><option value="ALL">All employees, with exemptions below</option><option value="SELECTED">Selected employees only</option></select></label>
        </div>
        <div className="max-h-52 overflow-auto border rounded-xl p-3 grid md:grid-cols-2 gap-3">
          {crew.filter(member => member.active !== false).map(member => {
            const field = policy.coverage === 'ALL' ? 'exemptEmployeeIds' : 'employeeIds';
            return <label key={member.id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={policy[field].includes(member.id!)} onChange={() => toggle(member.id!, field)}/>{member.crewName} · {member.outletId}{policy.coverage === 'ALL' ? ' · exempt' : ''}</label>;
          })}
        </div>
        <label className="flex items-start gap-3 text-sm"><input className="mt-1" type="checkbox" checked={policy.confirmed} onChange={e => setPolicy({ ...policy, confirmed: e.target.checked })}/><span>I confirm the eligible accrued-leave allowance, minutes-per-day conversion and grace rule. Deductions are proportional; uncovered deductions carry forward against future accrual. This policy does not deduct salary.</span></label>
        <Button className="!w-auto" isLoading={busy} onClick={() => { if (!window.confirm('Save this policy for future scheduled shifts? Earlier deductions remain in the audit history.')) return; void act(() => lateLeaveService.savePolicy(policy), 'Policy saved. No attendance before 1 January 2027 is deducted.'); }}>Save late-leave policy</Button>
      </fieldset>
      {!canConfigure && <p className="text-sm text-slate-500 mt-3">Only an owner or administrator can change the company policy.</p>}
    </Card>
    <Card title="Permissions and deduction history">
      <label className="text-sm">Employee<select className={inputClass} disabled={busy} value={employeeId} onChange={e => { setError(''); setEmployeeId(e.target.value); }}><option value="">Choose employee</option>{crew.map(member => <option key={member.id} value={member.id}>{member.crewName} · {member.outletId}</option>)}</select></label>
      {employeeId && <>
        <div className="flex flex-wrap gap-3 my-4"><Button variant="secondary" className="!w-auto" isLoading={busy} onClick={() => void act(async () => ({ summary: await lateLeaveService.summary(employeeId) }), 'Balance refreshed.')}>Refresh adjusted balance</Button>{canApprove && <Button variant="secondary" className="!w-auto" onClick={resetBalance} disabled={busy}>Set absolute leave balance</Button>}</div>
        {summary && <div className="rounded-xl bg-slate-50 p-4 text-sm space-y-2">
          <p>Available leave: <strong>{summary.availableBalanceDays.toFixed(2)} days</strong> · Late: {summary.lateMinutes} min · Approved: {summary.waivedMinutes} min · Deductible: {summary.deductionMinutes} min</p>
          <p>Net leave deduction: {summary.totalDeductionDays.toFixed(4)} days · Outstanding against future accrual: {summary.outstandingDeductionDays.toFixed(4)} days</p>
          {summary.warnings.map((warning,i) => <p key={i} className="text-amber-800">{warning}</p>)}
        </div>}
        {canApprove && <div className="border rounded-2xl p-4 mt-4 space-y-3">
          <p className="font-bold">Approve permission before or after attendance</p>
          <p className="text-sm text-slate-500">Later approval, including after seven days, restores the corresponding leave. Overlapping approvals do not restore it twice. A different manager must approve their own attendance.</p>
          <div className="grid md:grid-cols-3 gap-3">
            <label className="text-sm">Permission type<select className={inputClass} value={form.kind} onChange={e => setForm({ ...form, kind: e.target.value as any })}><option value="LATE_ARRIVAL">Late arrival</option><option value="TEMPORARY_EXIT">Approved temporary outing</option></select></label>
            <label className="text-sm">Shift date<input className={inputClass} type="date" min={LATE_LEAVE_START_DATE} value={form.date} onChange={e => setForm({ ...form, date: e.target.value, endDate: e.target.value })}/></label>
            <label className="text-sm">Approved from<input className={inputClass} type="time" value={form.startTime} onChange={e => setForm({ ...form, startTime: e.target.value })}/></label>
            <label className="text-sm">Approved until<input className={inputClass} type="time" value={form.endTime} onChange={e => setForm({ ...form, endTime: e.target.value })}/></label>
            <label className="text-sm">End date (overnight permission)<input className={inputClass} type="date" min={form.date} value={form.endDate} onChange={e => setForm({ ...form, endDate: e.target.value })}/></label>
          </div>
          <label className="text-sm block">Reason<textarea className={inputClass} value={form.reason} maxLength={1000} onChange={e => setForm({ ...form, reason: e.target.value })}/></label>
          <Button className="!w-auto" isLoading={busy} disabled={form.reason.trim().length < 3} onClick={() => void act(() => lateLeaveService.approveException(employeeId, form), 'Permission approved; eligible leave restored automatically.')}>Approve permission</Button>
        </div>}
        {summary && <>
          <div className="overflow-x-auto mt-4"><table className="w-full text-sm"><thead><tr className="text-left"><th className="p-2">Shift date</th><th className="p-2">Late minutes</th><th className="p-2">Waived</th><th className="p-2">Deductible</th><th className="p-2">Leave days</th><th className="p-2">Audit</th></tr></thead><tbody>{summary.entries.map(entry => <tr key={entry.id} className="border-t"><td className="p-2">{entry.date}</td><td className="p-2">{entry.lateMinutes}</td><td className="p-2">{entry.waivedMinutes}</td><td className="p-2">{entry.deductionMinutes}</td><td className="p-2">{entry.deductionDays.toFixed(4)}</td><td className="p-2"><button className="text-indigo-700 underline" onClick={() => void act(async () => { const result = await lateLeaveService.entryAudit(employeeId, entry.id); setAudit(result.audit); }, 'Audit history loaded.')}>History</button></td></tr>)}</tbody></table></div>
          {audit.length > 0 && <div className="rounded-xl bg-slate-50 p-4 mt-4 text-sm space-y-2"><p className="font-bold">Deduction audit history</p>{audit.map(row => <p key={row.revision}>{row.action} · {row.deltaMinutes > 0 ? '+' : ''}{row.deltaMinutes} min · {row.deltaDays.toFixed(4)} days · {row.reason} · {row.actorUid} · {new Date(row.createdAt).toLocaleString()}</p>)}</div>}
          <div className="mt-4 space-y-2">{summary.exceptions.map(exception => <div key={exception.id} className="border rounded-xl p-3 text-sm"><strong>{exception.date} · {exception.startTime}–{exception.endTime}</strong> · {exception.kind === 'LATE_ARRIVAL' ? 'Late arrival' : 'Temporary outing'} · {exception.status}<p>{exception.reason}</p><p className="text-xs text-slate-500">Approved by {exception.approvedBy} at {new Date(exception.approvedAt).toLocaleString()}</p>{canApprove && exception.status === 'APPROVED' && <button className="mt-2 text-red-700 underline" disabled={busy} onClick={() => { const reason = window.prompt('Reason for revoking this permission:'); if (reason?.trim()) void act(() => lateLeaveService.revokeException(employeeId, exception.id, reason), 'Permission revoked and deduction recalculated.'); }}>Revoke permission</button>}</div>)}</div>
          {canApprove && <Button variant="secondary" className="!w-auto mt-4" disabled={busy} onClick={() => { const reason = window.prompt('Reason for adopting corrected roster/check-in information:'); if (reason?.trim()) void act(() => lateLeaveService.reconcile(employeeId, reason), 'Corrected attendance reviewed and reconciled.'); }}>Reconcile corrected attendance</Button>}
        </>}
      </>}
    </Card>
  </div>;
};
