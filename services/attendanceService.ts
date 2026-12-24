
import type { LateLeaveSummary } from './lateLeavePolicy';
import { auth, db, firebase } from '../firebaseConfig';
import { AttendanceLog, LeaveRequest, AttendanceConfig, CrewMember, ShiftAssignment, AppConfig } from '../types';
import { getCachedSettingsDoc } from './configCache';
import { storeService } from './storeService';
import { baseLeaveDays } from './lateLeavePolicy';
import { isTenantModeEnabled, tenantService } from './tenantService';
import { currentTenantWriteId } from './tenantScope';

const currentTenantId = async (): Promise<string | undefined> => {
    if (!isTenantModeEnabled) return undefined;
    const uid = auth.currentUser?.uid;
    if (!uid) throw new Error('Please sign in to access this business data.');
    const membership = await tenantService.getActiveMembership(uid);
    if (!membership) throw new Error('No active business membership was found.');
    return membership.tenantId;
};

const withTenant = (query: firebase.firestore.Query, tenantId?: string) =>
    tenantId ? query.where('tenantId', '==', tenantId) : query;

const tenantPayload = async <T extends object>(payload: T) => {
    const tenantId = await currentTenantWriteId();
    return tenantId ? { ...payload, tenantId } : payload;
};

export const attendanceService = {
    // --- ADMIN: DATA FETCHING ---
    // `since` bounds the read to the window the caller actually renders —
    // without it every admin view open pays for the full `limit`.
    getAllLogs: async (limit: number = 1000, since?: Date): Promise<AttendanceLog[]> => {
        const tenantId = await currentTenantId();
        let query: firebase.firestore.Query = withTenant(db.collection('attendanceLogs'), tenantId);
        if (since) query = query.where('timestamp', '>=', since);
        const snap = await query.orderBy('timestamp', 'desc').limit(limit).get();
        // Store closure stops new operational use, not access to the
        // attendance audit trail. Older logs can also use a legacy outlet ID,
        // so filtering against today's active-store list hid valid records.
        return snap.docs.map(d => ({...d.data(), id: d.id} as AttendanceLog));
    },

    // Limit is a guardrail, not a filter: leave volume is small, but the
    // collection grows forever and balances only need leaves after each
    // member's reset date, which recent-first ordering preserves in practice.
    getAllLeaves: async (limit: number = 1000): Promise<LeaveRequest[]> => {
        const tenantId = await currentTenantId();
        const [snap, activeOutletIds] = await Promise.all([
            withTenant(db.collection('leaveRequests'), tenantId).orderBy('appliedAt', 'desc').limit(limit).get(),
            storeService.getActiveOutletIds(tenantId)
        ]);
        return snap.docs.map(d => ({...d.data(), id: d.id} as LeaveRequest)).filter(request => activeOutletIds.has(request.outletId));
    },

    // One doc per crew member per day — unbounded, this was the single
    // biggest read on the admin attendance screen.
    getAllShifts: async (sinceDate?: string): Promise<ShiftAssignment[]> => {
        const tenantId = await currentTenantId();
        let query: firebase.firestore.Query = withTenant(db.collection('shiftAssignments'), tenantId);
        if (sinceDate) query = query.where('date', '>=', sinceDate);
        const [snap, activeOutletIds] = await Promise.all([query.get(), storeService.getActiveOutletIds(tenantId)]);
        return snap.docs.map(d => ({...d.data(), id: d.id} as ShiftAssignment)).filter(assignment => activeOutletIds.has(assignment.outletId));
    },

    // --- CONFIG ---
    getConfig: async (): Promise<AttendanceConfig | null> => {
        const tenantId = await currentTenantId();
        const ref = tenantId ? db.collection('tenantSettings').doc(tenantId).collection('config').doc('attendanceConfig') : db.collection('settings').doc('attendanceConfig');
        const snap = await ref.get();
        return snap.exists ? (snap.data() as AttendanceConfig) : null;
    },

    saveConfig: async (config: any) => {
        const tenantId = await currentTenantId();
        const ref = tenantId ? db.collection('tenantSettings').doc(tenantId).collection('config').doc('attendanceConfig') : db.collection('settings').doc('attendanceConfig');
        return await ref.set(config, { merge: true });
    },

    getAppConfig: async (): Promise<AppConfig | null> => {
        const tenantId = await currentTenantId();
        if (tenantId) {
            const snap = await db.collection('tenantSettings').doc(tenantId).collection('config').doc('appConfig').get();
            return snap.exists ? (snap.data() as AppConfig) : null;
        }
        return (await getCachedSettingsDoc('appConfig')) as AppConfig | null;
    },

    // --- LEAVE MANAGEMENT ---
    updateLeaveStatus: async (id: string, status: 'APPROVED' | 'REJECTED') => {
        return await db.collection('leaveRequests').doc(id).update({ status });
    },

    deleteLeave: async (id: string) => {
        return await db.collection('leaveRequests').doc(id).delete();
    },

    submitLeave: async (request: Omit<LeaveRequest, 'id' | 'appliedAt'>) => {
        const payload = await tenantPayload(request);
        return await db.collection('leaveRequests').add({
            ...payload,
            appliedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
    },

    // --- CALCULATION ENGINE ---
    calculateLeaveBalance: (crew: CrewMember, approvedLeaves: LeaveRequest[], lateSummary?: LateLeaveSummary) => {
        // The summary uses the complete leave history, even when the late policy is off.
        if (lateSummary) return lateSummary.availableBalanceDays;
        const now = new Date();
        const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        return Number(baseLeaveDays(crew, approvedLeaves, localDate).toFixed(2));
    },

    // --- CREW: SPECIFIC FETCHING ---
    getCrewLogs: async (crewId: string, limit: number = 20, altId?: string): Promise<AttendanceLog[]> => {
        const tenantId = await currentTenantId();
        // Server-side ordering + limit so we read at most `limit` docs (×2 if a
        // legacy altId is also queried), instead of the crew member's whole history.
        // Requires composite index: attendanceLogs (crewId ASC, timestamp DESC).
        const fetch = (id: string) => withTenant(db.collection('attendanceLogs').where('crewId', '==', id), tenantId)
            .orderBy('timestamp', 'desc')
            .limit(limit)
            .get();

        const snaps = await Promise.all(
            altId && altId !== crewId ? [fetch(crewId), fetch(altId)] : [fetch(crewId)]
        );

        const seen = new Set<string>();
        const logs: AttendanceLog[] = [];
        snaps.forEach(snap => snap.docs.forEach(d => {
            if (!seen.has(d.id)) {
                seen.add(d.id);
                logs.push({ ...d.data(), id: d.id } as AttendanceLog);
            }
        }));

        logs.sort((a, b) => (b.timestamp?.seconds || 0) - (a.timestamp?.seconds || 0));
        return logs.slice(0, limit);
    },

    getCrewLeaves: async (crewId: string, limit: number = 20, altId?: string): Promise<LeaveRequest[]> => {
        const tenantId = await currentTenantId();
        // Server-side ordering + limit (composite index: leaveRequests
        // crewId ASC, appliedAt DESC) instead of reading the member's whole
        // leave history and slicing client-side.
        const fetch = (id: string) => withTenant(db.collection('leaveRequests').where('crewId', '==', id), tenantId)
            .orderBy('appliedAt', 'desc')
            .limit(limit)
            .get();

        const snaps = await Promise.all(
            altId && altId !== crewId ? [fetch(crewId), fetch(altId)] : [fetch(crewId)]
        );

        const seen = new Set<string>();
        const leaves: LeaveRequest[] = [];
        snaps.forEach(snap => snap.docs.forEach(d => {
            if (!seen.has(d.id)) {
                seen.add(d.id);
                leaves.push({ ...d.data(), id: d.id } as LeaveRequest);
            }
        }));

        leaves.sort((a, b) => (b.appliedAt?.seconds || 0) - (a.appliedAt?.seconds || 0));
        return leaves.slice(0, limit);
    },

    // The visible request list is limited to 20; balances must use the full history.
    getCrewBalanceLeaves: async (crewId: string, altId?: string): Promise<LeaveRequest[]> => {
        const tenantId = await currentTenantId();
        const fetch = (id: string) => withTenant(db.collection('leaveRequests').where('crewId', '==', id), tenantId).get();
        const snaps = await Promise.all(altId && altId !== crewId ? [fetch(crewId), fetch(altId)] : [fetch(crewId)]);
        const leaves = new Map<string, LeaveRequest>();
        snaps.forEach(snap => snap.docs.forEach(doc => leaves.set(doc.id, { ...doc.data(), id: doc.id } as LeaveRequest)));
        return [...leaves.values()];
    },

    getCrewShifts: async (dbId?: string, uid?: string): Promise<ShiftAssignment[]> => {
        const tenantId = await currentTenantId();
        let fetchedShifts: ShiftAssignment[] = [];
        if (dbId) {
            const s1 = await withTenant(db.collection('shiftAssignments').where('crewId', '==', dbId), tenantId).get();
            fetchedShifts = [...fetchedShifts, ...s1.docs.map(d => d.data() as ShiftAssignment)];
        }
        if (uid && uid !== dbId) {
            const s2 = await withTenant(db.collection('shiftAssignments').where('crewId', '==', uid), tenantId).get();
            const s2Data = s2.docs.map(d => d.data() as ShiftAssignment);
            const existingKeys = new Set(fetchedShifts.map(s => `${s.date}_${s.shiftName}`));
            s2Data.forEach(s => {
                if (!existingKeys.has(`${s.date}_${s.shiftName}`)) fetchedShifts.push(s);
            });
        }
        return fetchedShifts;
    },

    // --- ATTENDANCE ACTIONS ---
    logAttendance: async (data: any) => {
        const payload = await tenantPayload(data);
        return await db.collection('attendanceLogs').add({
            ...payload,
            timestamp: firebase.firestore.FieldValue.serverTimestamp()
        });
    },

    // --- CONTEXT ---
    getCrew: async (): Promise<CrewMember[]> => {
        const tenantId = await currentTenantId();
        const snap = await withTenant(db.collection('crew'), tenantId).get();
        return snap.docs.map(d => ({...d.data(), id: d.id} as CrewMember));
    }
};
