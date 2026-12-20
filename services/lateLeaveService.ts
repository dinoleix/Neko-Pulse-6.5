import { auth } from '../firebaseConfig';
import { currentTenantId } from './tenantScope';
import type { LateLeavePolicy, LateLeavePolicyVersion, LateLeaveSummary } from './lateLeavePolicy';
async function request<T>(body: Record<string, unknown>): Promise<T> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in to review attendance adjustments.');
  const tenantId = await currentTenantId();
  const response = await fetch('/api/late-leave', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await user.getIdToken()}` },
    body: JSON.stringify({ ...body, ...(tenantId ? { tenantId } : {}) }), signal: AbortSignal.timeout(60000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Late-leave service is unavailable.');
  return result;
}
export const lateLeaveService = {
  state: () => request<{ policy: LateLeavePolicy; configured: boolean; canConfigure: boolean; canApprove: boolean; timezone: string; versions: LateLeavePolicyVersion[] }>({ action: 'state' }),
  savePolicy: (policy: LateLeavePolicy) => request({ action: 'savePolicy', policy, requestId: crypto.randomUUID() }),
  summary: async (employeeId: string): Promise<LateLeaveSummary> => (await request<{ summary: LateLeaveSummary }>({ action: 'summary', employeeId })).summary,
  summaries: async (employeeIds: string[]): Promise<Record<string, LateLeaveSummary>> => {
    const result: Record<string, LateLeaveSummary> = {};
    if (!employeeIds.length) return result;
    for (let i = 0; i < employeeIds.length; i += 10) {
      const page = await request<{ summaries: LateLeaveSummary[] }>({ action: 'summaries', employeeIds: employeeIds.slice(i, i + 10) });
      page.summaries.forEach(summary => { result[summary.employeeId] = summary; });
    }
    return result;
  },
  approveException: (employeeId: string, exception: { kind: 'LATE_ARRIVAL' | 'TEMPORARY_EXIT'; date: string; startTime: string; endTime: string; endDate: string; reason: string }) => request<{ summary: LateLeaveSummary }>({ action: 'approveException', employeeId, exception }),
  revokeException: (employeeId: string, exceptionId: string, reason: string) => request<{ summary: LateLeaveSummary }>({ action: 'revokeException', employeeId, exceptionId, reason }),
  reconcile: (employeeId: string, reason: string) => request<{ summary: LateLeaveSummary }>({ action: 'reconcile', employeeId, reason }),
  entryAudit: (employeeId: string, entryId: string) => request<{ audit: Array<{ revision: number; action: string; deltaMinutes: number; deltaDays: number; reason: string; actorUid: string; createdAt: string }> }>({ action: 'entryAudit', employeeId, entryId }),
  setOverride: (employeeId: string, value: number | null) => request<{ summary: LateLeaveSummary }>({ action: 'setOverride', employeeId, value }),
};
