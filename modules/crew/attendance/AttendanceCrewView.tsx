import { lateLeaveService } from '../../../services/lateLeaveService';
import type { LateLeaveSummary } from '../../../services/lateLeavePolicy';

import React, { useState, useEffect, useRef } from 'react';
// @fix: Added firebase to imports to fix "Cannot find name 'firebase'" error on line 174
import { db, firebase } from '../../../firebaseConfig';
import { attendanceService } from '../../../services/attendanceService';
import { CurrentUser, AttendanceLog, LeaveRequest, ShiftAssignment, CrewMember, AttendanceConfig } from '../../../types';
import { Button, Card, Input, Badge, Select, TextArea } from '../../../components/SharedComponents';
import { QrCode, Camera, LogIn, LogOut, XCircle, Plus, Info, Calendar } from 'lucide-react';
import { format, differenceInMinutes, startOfDay, differenceInDays } from 'date-fns';
import jsQR from 'jsqr';
import { formatInTimeZone, getShiftedDate, isTodayInTimeZone, DEFAULT_TIMEZONE } from '../../../utils/dateFormatter';

const formatLateDuration = (minutes: number) => {
   const hours = Math.floor(minutes / 60);
   const remainingMinutes = minutes % 60;
   if (!hours) return `${minutes} min`;
   return `${hours} hr${hours === 1 ? '' : 's'}${remainingMinutes ? ` ${remainingMinutes} min` : ''}`;
};

export const AttendanceCrewView: React.FC<{ currentUser: CurrentUser }> = ({ currentUser }) => {
   const [activeTab, setActiveTab] = useState<'LOGS' | 'LEAVES'>('LOGS');
   const [lateSummary, setLateSummary] = useState<LateLeaveSummary | null>(null);
   const [lateError, setLateError] = useState('');
   const lateGeneration = useRef(0);
   const [logs, setLogs] = useState<AttendanceLog[]>([]);
   const [leaves, setLeaves] = useState<LeaveRequest[]>([]);
   const [balanceLeaves, setBalanceLeaves] = useState<LeaveRequest[]>([]);
   const [assignments, setAssignments] = useState<ShiftAssignment[]>([]); 
   const [myProfile, setMyProfile] = useState<CrewMember | null>(null);
   const [attConfig, setAttConfig] = useState<AttendanceConfig | null>(null);
   
   const [isRequesting, setIsRequesting] = useState(false);
   const [newLeave, setNewLeave] = useState<Partial<LeaveRequest>>({
      type: 'CASUAL',
      startDate: '',
      endDate: '',
      reason: ''
   });
   const [isLoading, setIsLoading] = useState(false);
   const [timezone, setTimezone] = useState(DEFAULT_TIMEZONE);
   const [scanStatus, setScanStatus] = useState("Align Kiosk QR in frame");
   const [isScanning, setIsScanning] = useState(false);
   const videoRef = useRef<HTMLVideoElement>(null);
   const scanIntervalRef = useRef<any>(null);
   const isProcessingRef = useRef(false);

   useEffect(() => {
      attendanceService.getAppConfig().then(cfg => {
          if (cfg) setTimezone(cfg.timezone || DEFAULT_TIMEZONE);
      });
      attendanceService.getConfig().then(cfg => {
          setAttConfig(cfg);
      });
      loadData();
      return () => { lateGeneration.current++; stopScanner(); };
   }, [currentUser]);

   const loadData = async () => {
       const generation = ++lateGeneration.current;
       const uid = currentUser.uid;
       const dbId = currentUser.dbId;
       
       // We'll try to fetch logs for both UID and DBID to be safe during migration
       // but primarily we should move towards using UID for ownership-based records
       const targetId = uid; 

       try {
           const [logsData, leavesData, balanceLeavesData, shiftsData, crewData] = await Promise.all([
               attendanceService.getCrewLogs(uid, 20, dbId),
               attendanceService.getCrewLeaves(uid, 20, dbId),
               attendanceService.getCrewBalanceLeaves(uid, dbId),
               attendanceService.getCrewShifts(dbId, uid),
               db.collection('crew').doc(dbId || uid).get()
           ]);

           setLogs(logsData);
           setLeaves(leavesData);
           setBalanceLeaves(balanceLeavesData);
           setAssignments(shiftsData);
           if (crewData.exists) {
               setMyProfile({...crewData.data(), id: crewData.id} as CrewMember);
               setLateError(''); setLateSummary(null);
               void lateLeaveService.summary(crewData.id).then(value => { if (lateGeneration.current === generation) setLateSummary(value); }).catch(error => { if (lateGeneration.current === generation) { setLateSummary(null); setLateError(error.message); } });
           }
       } catch (e) {
           console.error("Crew Load Error", e);
       }
   };

   // --- SCANNER LOGIC ---
   const startScanner = async () => {
       isProcessingRef.current = false;
       setIsScanning(true);
       setScanStatus("Camera Starting...");
       try {
           let stream;
           try {
               stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
           } catch (e) {
               stream = await navigator.mediaDevices.getUserMedia({ video: true });
           }

           if (videoRef.current) {
               videoRef.current.srcObject = stream;
               videoRef.current.setAttribute('playsinline', 'true');
               videoRef.current.play();
               
               scanIntervalRef.current = setInterval(() => {
                   if (!videoRef.current) return;
                   const canvas = document.createElement('canvas');
                   // Downscale for performance
                   const scale = Math.min(1, 640 / videoRef.current.videoWidth);
                   canvas.width = videoRef.current.videoWidth * scale;
                   canvas.height = videoRef.current.videoHeight * scale;
                   
                   if (canvas.width === 0) return;
                   const ctx = canvas.getContext('2d');
                   if (!ctx) return;
                   ctx.drawImage(videoRef.current, 0, 0, canvas.width, canvas.height);
                   const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                   
                   // Robust decoder detection
                   let decoder = jsQR;
                   if ((jsQR as any).default) decoder = (jsQR as any).default;
                   
                   if (decoder && typeof decoder === 'function') {
                       const code = decoder(imageData.data, imageData.width, imageData.height, { inversionAttempts: 'dontInvert' });
                       if (code) {
                           handleScanResult(code.data);
                       } else {
                           setScanStatus("Scanning...");
                       }
                   } else {
                       console.error("jsQR decoder not found or not a function", decoder, jsQR);
                       setScanStatus("Scanner Error: jsQR missing");
                   }
               }, 500);
           }
       } catch (e) {
           console.error("Camera Access Error:", e);
           alert("Could not access camera.");
           setIsScanning(false);
       }
   };

   const stopScanner = () => {
       if (scanIntervalRef.current) clearInterval(scanIntervalRef.current);
       if (videoRef.current && videoRef.current.srcObject) {
           (videoRef.current.srcObject as MediaStream).getTracks().forEach(t => t.stop());
       }
       setIsScanning(false);
   };

   const handleScanResult = async (data: string) => {
       if (isProcessingRef.current) return;
       
       try {
           console.log("QR Data detected:", data);
           const payload = JSON.parse(data);
           if (payload.type === 'NEKO_KIOSK_AUTH' && payload.timestamp) {
               if (currentUser.tenantId && payload.tenantId !== currentUser.tenantId) {
                   setScanStatus('This kiosk belongs to another business.');
                   return;
               }
               if (Math.abs(Date.now() - payload.timestamp) > 60000) {
                   setScanStatus("Expired QR. Refresh Kiosk.");
                   return;
               }
               
               isProcessingRef.current = true;
               setScanStatus("QR Recognized! Processing...");
               
               await logAttendance(payload.outletId);
               stopScanner();
           } else {
               setScanStatus("Invalid Neko QR");
           }
       } catch (e) {
           console.error("QR Parse Error:", e);
           setScanStatus("Scan Error: Invalid QR format");
           isProcessingRef.current = false;
       }
   };

   const logAttendance = async (outletId: string) => {
       const uid = currentUser.uid;
       const dbId = currentUser.dbId;
       
       console.log("Logging attendance (16h mode) for UID:", uid, "DBID:", dbId);
       
       try {
           setScanStatus("Processing...");
           
           // Fetch last 5 logs to determine state
           const recentLogs = await attendanceService.getCrewLogs(uid, 5, dbId);
           
           // 5-minute cooldown guardrail
           if (recentLogs.length > 0) {
               const lastLog = recentLogs[0];
               const lastLogTime = lastLog.timestamp?.toDate ? lastLog.timestamp.toDate() : new Date(lastLog.timestamp);
               if (differenceInMinutes(new Date(), lastLogTime) < 5) {
                   setScanStatus("Cooldown active (5m)");
                   alert("Already scanned recently! Please wait 5 minutes between actions.");
                   return;
               }
           }

           let type: 'CHECK_IN' | 'CHECK_OUT' = 'CHECK_IN';
           let docToUpdateId: string | null = null;

           if (recentLogs.length > 0) {
               const lastLog = recentLogs[0];
               const lastLogTime = lastLog.timestamp?.toDate ? lastLog.timestamp.toDate() : new Date(lastLog.timestamp);
               const minsSinceLast = differenceInMinutes(new Date(), lastLogTime);

               if (lastLog.type === 'CHECK_IN') {
                   // If last was IN and < 14 hours ago, this is an OUT
                   if (minsSinceLast < 840) {
                       type = 'CHECK_OUT';
                   } else {
                       // Forgot to check out for > 14 hours, start new IN
                       type = 'CHECK_IN';
                   }
               } else if (lastLog.type === 'CHECK_OUT') {
                   // If last was OUT, check the IN that preceded it
                   const precedingIn = recentLogs.find(l => l.type === 'CHECK_IN');
                   if (precedingIn) {
                       const inTime = precedingIn.timestamp?.toDate ? precedingIn.timestamp.toDate() : new Date(precedingIn.timestamp);
                       // If the original check-in was < 14 hours ago, update the existing OUT (Last-Out logic)
                       if (differenceInMinutes(new Date(), inTime) < 840) {
                           type = 'CHECK_OUT';
                           docToUpdateId = lastLog.id!;
                       }
                   }
               }
           }

           setScanStatus("Saving to database...");

           if (docToUpdateId) {
               try {
                   await db.collection('attendanceLogs').doc(docToUpdateId).update({
                       timestamp: firebase.firestore.FieldValue.serverTimestamp(),
                       method: 'QR_SCAN'
                   });
               } catch (updateErr: any) {
                   console.warn("Update failed, creating new log instead.");
                   await attendanceService.logAttendance({
                       crewId: uid,
                       crewName: currentUser.name,
                       outletId: outletId,
                       type: type,
                       method: 'QR_SCAN', 
                   });
               }
           } else {
               await attendanceService.logAttendance({
                   crewId: uid,
                   crewName: currentUser.name,
                   outletId: outletId,
                   type: type,
                   method: 'QR_SCAN', 
               });
           }
           
           setScanStatus("Success!");
           alert(type === 'CHECK_IN' ? "Welcome! Checked In." : "Goodbye! Checked Out.");
           loadData();
       } catch (e: any) {
           console.error("Attendance Log Error:", e);
           setScanStatus("Error saving log");
           alert("Failed to log attendance: " + (e.message || "Unknown error"));
       }
   };

   const submitLeave = async () => {
       if(!newLeave.startDate || !newLeave.endDate || !newLeave.reason) {
           alert("Please fill all fields");
           return;
       }

       // 3-day advance notice rule
       const today = startOfDay(new Date());
       const start = startOfDay(new Date(newLeave.startDate));
       const diff = differenceInDays(start, today);
       
       if (diff < 3) {
           alert("Leave requests must be submitted at least 3 days in advance. Please contact your manager for urgent requests.");
           return;
       }

       setIsLoading(true);
       try {
           await attendanceService.submitLeave({
               // Must be the auth UID: security rules verify crewId ==
               // request.auth.uid on create. (Legacy dbId here was rejected.)
               crewId: currentUser.uid,
               crewName: currentUser.name || 'Unknown',
               outletId: currentUser.outletId || '',
               type: newLeave.type as any,
               startDate: newLeave.startDate!,
               endDate: newLeave.endDate!,
               reason: newLeave.reason!,
               status: 'PENDING'
           });
           setIsRequesting(false);
           setNewLeave({ type: 'CASUAL', startDate: '', endDate: '', reason: '' });
           loadData();
           alert("Leave request submitted");
       } catch(e) {
           alert("Error submitting leave request");
       } finally {
           setIsLoading(false);
       }
   };

   const availableBalance = myProfile ? attendanceService.calculateLeaveBalance(myProfile, balanceLeaves, lateSummary || undefined) : 0;

   return (
      <div className="space-y-6">
         {isScanning && (
             <div className="fixed inset-0 z-[100] bg-black flex flex-col">
                 <div className="flex-1 relative">
                     <video ref={videoRef} className="w-full h-full object-cover" autoPlay muted playsInline></video>
                     <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                         <div className="w-64 h-64 border-4 border-emerald-500 rounded-2xl border-dashed"></div>
                     </div>
                     <div className="absolute top-8 left-0 right-0 text-center">
                         <span className="bg-black/60 text-white px-4 py-2 rounded-full font-bold">{scanStatus}</span>
                     </div>
                 </div>
                 <div className="p-6 bg-slate-900">
                     <Button variant="secondary" onClick={stopScanner} className="w-full">
                         <XCircle className="w-5 h-5 mr-2"/> Cancel Scan
                     </Button>
                 </div>
             </div>
         )}

         <div className="flex justify-between items-center">
             <h1 className="text-2xl font-bold">My Attendance</h1>
         </div>

         {attConfig?.lateLeaveConfigured && lateError && <p role="alert" className="rounded-xl bg-amber-50 p-4 text-amber-900 text-sm">Your adjusted leave balance is unavailable. The balance is hidden until late deductions can be verified. Please refresh or contact your manager.</p>}
         {attConfig?.showLeaveBalanceInApp !== false && lateSummary?.configured && <div className="bg-white p-5 rounded-2xl border border-slate-100 text-sm space-y-2">
           <div className="flex justify-between items-center"><p className="font-bold">Late-minute adjustments</p><button className="text-indigo-700 underline" onClick={() => void loadData()}>Refresh</button></div>
           <p>Accumulated late minutes: {lateSummary.lateMinutes} · Approved/waived: {lateSummary.waivedMinutes} · Deductible: {lateSummary.deductionMinutes}</p>
           <p>Net leave deduction: {lateSummary.totalDeductionDays.toFixed(4)} days. Remaining deduction against future accrual: {lateSummary.outstandingDeductionDays.toFixed(4)} days.</p>
           <p className="text-slate-500">Manager permissions can restore earlier deductions, including approvals made days later.</p>
           {lateSummary.warnings.map((warning,index) => <p key={index} className="text-amber-800">{warning}</p>)}
           <details><summary className="cursor-pointer font-bold">View deduction history</summary><div className="mt-3 space-y-2">{lateSummary.entries.map(entry => <p key={entry.id}>{entry.date}: {entry.lateMinutes} min late, {entry.waivedMinutes} min waived, {entry.deductionDays.toFixed(4)} leave days deducted</p>)}</div></details>
         </div>}

         {/* LARGE SCAN CARD */}
         <div 
            onClick={startScanner}
            className="bg-indigo-600 hover:bg-indigo-700 text-white p-6 rounded-2xl shadow-xl shadow-indigo-200 cursor-pointer transition-transform active:scale-95 flex items-center justify-between"
         >
             <div className="flex items-center gap-4">
                 <div className="p-3 bg-white/20 rounded-xl">
                     <QrCode className="w-8 h-8"/>
                 </div>
                 <div>
                     <h3 className="text-xl font-bold">Scan Kiosk</h3>
                     <p className="text-indigo-200 text-sm">Check In or Out</p>
                 </div>
             </div>
             <Camera className="w-6 h-6 opacity-50"/>
         </div>

         {/* LEAVE BALANCE SUMMARY CARD - OPTIONAL DISPLAY */}
         {attConfig?.showLeaveBalanceInApp !== false && (
             <div className="bg-white p-6 rounded-3xl shadow-sm border border-slate-100 animate-in fade-in duration-500">
                 <div className="flex justify-between items-center mb-4">
                     <div className="flex items-center gap-2">
                         <Calendar className="w-5 h-5 text-indigo-500"/>
                         <span className="font-bold text-slate-700">Available Leave Balance</span>
                     </div>
                     <Badge variant={availableBalance < 0 ? "danger" : "success"} className="!text-lg !py-1 !px-4">{attConfig?.lateLeaveConfigured && !lateSummary ? 'Balance unavailable' : `${availableBalance} Days`}</Badge>
                 </div>
                 {lateSummary?.configured && <div className="mb-4 rounded-2xl border border-amber-100 bg-amber-50 p-3 text-sm text-amber-950">
                    <p className="font-bold">Late-coming time deducted: {lateSummary.deductionMinutes} min ({formatLateDuration(lateSummary.deductionMinutes)})</p>
                    <p className="mt-1 text-xs">Equivalent to {lateSummary.totalDeductionDays.toFixed(4)} leave days deducted.</p>
                 </div>}
                 <div className="flex gap-3 bg-indigo-50 p-3 rounded-2xl border border-indigo-100/50 text-indigo-800">
                    <Info className="w-4 h-4 flex-shrink-0 mt-0.5 opacity-60"/>
                    <p className="text-[10px] leading-tight opacity-80">
                        You earn 1.5 days for every 31 days worked since your joining or last reset date. Approved leave is deducted from your balance. Future accrual offsets any negative balance.
                    </p>
                 </div>
             </div>
         )}

         <div className="flex bg-white rounded-xl p-1 border border-slate-200">
            <button onClick={() => setActiveTab('LOGS')} className={`flex-1 py-2 text-sm font-bold rounded-lg transition-all ${activeTab === 'LOGS' ? 'bg-slate-800 text-white shadow-md' : 'text-slate-500'}`}>History</button>
            <button onClick={() => setActiveTab('LEAVES')} className={`flex-1 py-2 text-sm font-bold rounded-lg transition-all ${activeTab === 'LEAVES' ? 'bg-slate-800 text-white shadow-md' : 'text-slate-500'}`}>Leaves</button>
         </div>

         {activeTab === 'LOGS' && (
            <Card title="Recent Activity">
               <div className="space-y-3">
                  {logs.map(l => {
                      let latenessElement = null;
                      if (l.type === 'CHECK_IN') {
                          const logTime = l.timestamp.toDate ? l.timestamp.toDate() : new Date(l.timestamp);
                          const logTimeTz = getShiftedDate(logTime, timezone);
                          const dateStr = format(logTimeTz, 'yyyy-MM-dd');
                          const shift = assignments.find(a => a.date === dateStr);
                          if (shift && !shift.isDayOff && shift.startTime) {
                              const [h, m] = shift.startTime.split(':').map(Number);
                              const shiftStart = new Date(logTimeTz);
                              shiftStart.setHours(h, m, 0, 0);
                              const diff = differenceInMinutes(logTimeTz, shiftStart);
                              if (diff > 0) {
                                  latenessElement = <Badge variant="danger" className="ml-2 !text-[10px]">Late +{diff}m</Badge>;
                              } else {
                                  latenessElement = <Badge variant="success" className="ml-2 !text-[10px] !bg-emerald-100 !text-emerald-700">On Time</Badge>;
                              }
                          }
                      }

                      return (
                         <div key={l.id} className="flex justify-between items-center bg-slate-50 p-3 rounded-xl border border-slate-100">
                            <div className="flex items-center gap-3">
                               <div className={`p-2 rounded-lg ${l.type === 'CHECK_IN' ? 'bg-emerald-100 text-emerald-600' : 'bg-orange-100 text-orange-600'}`}>
                                  {l.type === 'CHECK_IN' ? <LogIn className="w-5 h-5"/> : <LogOut className="w-5 h-5"/>}
                               </div>
                               <div>
                                  <div className="font-bold text-slate-700 flex items-center">
                                      {l.type === 'CHECK_IN' ? 'Check In' : 'Check Out'}
                                      {latenessElement}
                                  </div>
                                  <div className="text-xs text-slate-400">{formatInTimeZone(l.timestamp.toDate(), 'MMM d, yyyy', timezone)}</div>
                               </div>
                            </div>
                            <div className="text-right">
                               <div className="font-mono font-bold text-slate-800">{formatInTimeZone(l.timestamp.toDate(), 'h:mm a', timezone)}</div>
                               <Badge variant="neutral" className="!text-[10px]">{l.method}</Badge>
                            </div>
                         </div>
                      );
                  })}
                  {logs.length === 0 && <p className="text-center text-slate-400 py-4">No recent records.</p>}
               </div>
            </Card>
         )}

         {activeTab === 'LEAVES' && (
            <div className="space-y-6">
               {!isRequesting ? (
                  <Button onClick={() => setIsRequesting(true)}>
                     <Plus className="w-4 h-4 mr-2"/> New Leave Request
                  </Button>
               ) : (
                  <Card title="New Request" className="border-2 border-indigo-100">
                     <div className="space-y-4">
                        <div>
                           <label className="text-xs font-bold text-slate-400 uppercase mb-1 block">Leave Type</label>
                           <Select value={newLeave.type} onChange={e => setNewLeave({...newLeave, type: e.target.value as any})}>
                              <option value="CASUAL">Casual Leave</option>
                              <option value="SICK">Sick Leave</option>
                              <option value="VACATION">Vacation</option>
                           </Select>
                        </div>
                        <div className="grid grid-cols-2 gap-4">
                           <div>
                              <label className="text-xs font-bold text-slate-400 uppercase mb-1 block">From</label>
                              <Input type="date" value={newLeave.startDate} onChange={e => setNewLeave({...newLeave, startDate: e.target.value})} />
                           </div>
                           <div>
                              <label className="text-xs font-bold text-slate-400 uppercase mb-1 block">To</label>
                              <Input type="date" value={newLeave.endDate} onChange={e => setNewLeave({...newLeave, endDate: e.target.value})} />
                           </div>
                        </div>
                        <div>
                           <label className="text-xs font-bold text-slate-400 uppercase mb-1 block">Reason</label>
                           <TextArea placeholder="Why are you taking leave?" value={newLeave.reason} onChange={e => setNewLeave({...newLeave, reason: e.target.value})} />
                        </div>
                        <div className="flex gap-2">
                           <Button variant="secondary" onClick={() => setIsRequesting(false)}>Cancel</Button>
                           <Button onClick={submitLeave} isLoading={isLoading}>Submit Request</Button>
                        </div>
                     </div>
                  </Card>
               )}

               <div className="space-y-3">
                  {leaves.map(l => (
                     <div key={l.id} className="bg-white p-4 rounded-xl border border-slate-100 shadow-sm">
                        <div className="flex justify-between items-start mb-2">
                           <div>
                              <div className="font-bold text-slate-800">{l.type} Leave</div>
                              <div className="text-xs text-slate-500">
                                 {format(new Date(l.startDate), 'MMM d')} - {format(new Date(l.endDate), 'MMM d, yyyy')}
                              </div>
                           </div>
                           <Badge variant={l.status === 'APPROVED' ? 'success' : l.status === 'REJECTED' ? 'danger' : 'warning'}>
                              {l.status}
                           </Badge>
                        </div>
                        <p className="text-sm text-slate-600 italic">"{l.reason}"</p>
                     </div>
                  ))}
                  {leaves.length === 0 && <p className="text-center text-slate-400 py-4">No leave history.</p>}
               </div>
            </div>
         )}
      </div>
   );
};
