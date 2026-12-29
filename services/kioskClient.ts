import { auth } from '../firebaseConfig';
import { currentTenantId } from './tenantScope';
export async function kioskRequest(body: Record<string, unknown>, authenticated = false) {
  const user = auth.currentUser;
  if (authenticated && !user) throw new Error('Please sign in again.');
  const tenantId = authenticated ? await currentTenantId() : body.tenantId;
  const response = await fetch('/api/kiosk-attendance', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: `Bearer ${await user!.getIdToken()}` } : {}) }, body: JSON.stringify({ ...body, tenantId }), signal: AbortSignal.timeout(20000) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Tablet attendance is unavailable.');
  return result;
}
