import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
const bundle = await build({ entryPoints: [new URL('../api/kiosk-attendance.ts', import.meta.url).pathname], bundle: true, write: false, format: 'esm', platform: 'node', plugins: [{ name: 'fake-admin', setup(build) {
  build.onResolve({ filter: /^firebase-admin\// }, args => ({ path: args.path, namespace: 'fake' }));
  build.onLoad({ filter: /.*/, namespace: 'fake' }, args => ({ contents: args.path.endsWith('/app') ? 'export const getApps=()=>[{}];export const cert=x=>x;export const initializeApp=()=>{};' : args.path.endsWith('/auth') ? 'export const getAuth=()=>globalThis.tabletTest.auth;' : 'export const getFirestore=()=>globalThis.tabletTest.db;export const FieldValue={serverTimestamp:()=>({toMillis:()=>Date.now(),toDate:()=>new Date()})};export const Timestamp={fromMillis:x=>({toMillis:()=>x,toDate:()=>new Date(x)})};', loader: 'js' }));
} }] });
const handler = (await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)).default;
function setup() {
  process.env.TENANT_MODE = 'enabled';
  const records = new Map(Object.entries({
    'tenants/one': {}, 'tenants/two': {},
    'tenantMemberships/one_owner': { uid: 'owner', tenantId: 'one', active: true, personType: 'OWNER', outletIds: ['A'] },
    'tenantMemberships/two_other': { uid: 'other', tenantId: 'two', active: true, personType: 'OWNER', outletIds: ['B'] },
    'tenantMemberships/one_mgr': { uid: 'mgr', tenantId: 'one', active: true, personType: 'MANAGER', outletIds: ['A'] },
    'tenantMemberships/one_crew': { uid: 'crew', tenantId: 'one', active: true, personType: 'CREW', outletIds: ['A'] },
    'crew/profile': { authUid: 'crew', tenantId: 'one', outletId: 'A', crewName: 'Synthetic Crew', active: true, crewCode: '1234' },
    'stores/a': { tenantId: 'one', outletId: 'A', isActive: true, name: 'Store A' },
    'stores/b': { tenantId: 'two', outletId: 'B', isActive: true, name: 'Store B' },
  }));
  let auto = 0;
  const snapshot = key => ({ id: key.split('/').at(-1), ref: doc(key), exists: records.has(key), data: () => records.get(key) });
  const doc = key => ({ id: key.split('/').at(-1), key, get: async () => snapshot(key), update: async patch => { records.set(key, { ...records.get(key), ...patch }); }, collection: child => collection(`${key}/${child}`) });
  const collection = path => {
    const query = (filters = [], cap = Infinity) => ({ where: (k, op, v) => query([...filters, [k, op, v]], cap), limit: n => query(filters, n), orderBy: () => query(filters, cap), get: async () => {
      const docs = [...records].filter(([key, value]) => key.startsWith(path + '/') && !key.slice(path.length + 1).includes('/') && filters.every(([k, op, v]) => op === '==' ? value[k] === v : true)).slice(0, cap).map(([key]) => snapshot(key));
      return { docs, size: docs.length, empty: !docs.length };
    } }); return { ...query(), doc: id => doc(`${path}/${id || ++auto}`) };
  };
  const writer = () => { const writes = []; return { get: ref => ref.get(), create: (ref, value) => { if (records.has(ref.key)) throw new Error('exists'); writes.push([ref.key, value]); }, update: (ref, value) => writes.push([ref.key, { ...records.get(ref.key), ...value }]), set: (ref, value) => writes.push([ref.key, value]), commit: async () => writes.forEach(([key, value]) => records.set(key, value)) }; };
  globalThis.tabletTest = { db: { collection, batch: writer, runTransaction: async fn => { const tx = writer(); const result = await fn(tx); await tx.commit(); return result; } }, auth: { verifyIdToken: async token => { if (!['crew', 'owner', 'other', 'mgr'].includes(token)) throw new Error('invalid'); return { uid: token }; } } };
  return records;
}
async function call(action, body = {}, { cookie, uid, tenantId = 'one', origin = 'https://pulse.test' } = {}) {
  let status = 200, result; const headers = {};
  await handler({ method: 'POST', headers: { host: 'pulse.test', origin, ...(uid ? { authorization: `Bearer ${uid}` } : {}), ...(cookie ? { cookie } : {}), 'x-forwarded-for': '127.0.0.1' }, body: { action, tenantId, ...body } }, { setHeader(k,v) { headers[k] = v; }, status(s) { status = s; return this; }, json(r) { result = r; return this; } });
  return { status, body: result, cookie: headers['Set-Cookie']?.split(';')[0], headers };
}
async function pair(records) {
  const start = await call('pairStart'); assert.equal(start.status, 200);
  assert.equal((await call('approve', { code: start.body.code, label: 'Store tablet', outletId: 'A' }, { uid: 'owner' })).status, 200);
  return start;
}
test('new tablet cannot obtain config, QR or submit PIN; old QR formats rejected', async () => {
  setup(); for (const action of ['config','qr','clock']) assert.equal((await call(action, { crewCode: '1234' })).status, 403);
  assert.equal((await call('scan', { outletId: 'A', timestamp: Date.now() }, { uid:'crew' })).status, 400);
});
test('only an owner in the same tenant can approve, code expires and cannot be reused', async () => {
  const records = setup(); const start = await call('pairStart');
  for (const uid of ['mgr','crew']) assert.equal((await call('approve', { code:start.body.code,label:'Tablet',outletId:'A' }, {uid})).status,403);
  assert.equal((await call('approve', { code:start.body.code,label:'Tablet',outletId:'B' }, {uid:'other',tenantId:'two'})).status,400);
  const p = records.get('attendanceKioskPairings/' + start.body.code); p.expiresAt = { toMillis: () => Date.now()-1 };
  assert.equal((await call('approve', { code:start.body.code,label:'Tablet',outletId:'A' }, {uid:'owner'})).status,400);
  const valid = await pair(records);
  assert.equal((await call('approve', {code:valid.body.code,label:'Again',outletId:'A'}, {uid:'owner'})).status,400);
});
test('cookie is secure and HttpOnly; fixed store ignores injected outlet; pairing survives reload', async () => {
  const records = setup(); const paired = await pair(records);
  assert.match(paired.headers['Set-Cookie'], /HttpOnly; Secure; SameSite=Strict/);
  assert.equal((await call('pairStatus', {}, { cookie:paired.cookie })).body.status,'ACTIVE');
  const config = await call('config', {outletId:'B'}, {cookie:paired.cookie}); assert.equal(config.body.outletId,'A');
  assert.equal((await call('qr', {}, {cookie:paired.cookie,tenantId:'two'})).status,403);
  assert.equal((await call('pairStart', {}, {cookie:paired.cookie})).status,409);
});
test('valid scan records attendance once and forged or expired tickets fail', async () => {
  const records = setup(); const paired = await pair(records); const qr = await call('qr', {}, {cookie:paired.cookie}); const payload = JSON.parse(qr.body.payload);
  assert.equal((await call('scan', payload)).status,401);
  assert.equal((await call('scan', {...payload,token:'0'.repeat(64)}, {uid:'crew'})).status,403);
  assert.equal((await call('scan', payload, {uid:'crew'})).status,200);
  assert.equal((await call('scan', payload, {uid:'crew'})).status,429);
  assert.equal([...records.keys()].filter(k=>k.startsWith('attendanceLogs/')).length,1);
  records.get('attendanceKioskDevices/'+payload.deviceId).qrExpiresAt=Date.now()-1;
  assert.equal((await call('scan', payload, {uid:'crew'})).status,403);
});
test('revoke stops both outstanding QR scans and PIN; managers cannot revoke', async () => {
  const records = setup(); const paired = await pair(records); const qr = await call('qr', {}, {cookie:paired.cookie}); const payload=JSON.parse(qr.body.payload);
  assert.equal((await call('revoke',{deviceId:payload.deviceId},{uid:'mgr'})).status,403);
  assert.equal((await call('revoke',{deviceId:payload.deviceId},{uid:'owner'})).status,200);
  assert.equal((await call('scan',payload,{uid:'crew'})).status,403);
  assert.equal((await call('clock',{crewCode:'1234'},{cookie:paired.cookie})).status,403);
});
test('closed stores, wrong employee outlet, disabled QR/PIN and foreign origins fail', async () => {
  const records = setup(); const paired=await pair(records); const qr=await call('qr',{}, {cookie:paired.cookie}); const payload=JSON.parse(qr.body.payload);
  assert.equal((await call('pairStart',{}, {origin:'https://elsewhere.test'})).status,403);
  records.get('crew/profile').outletId='B'; assert.equal((await call('scan',payload,{uid:'crew'})).status,403);
  records.get('crew/profile').outletId='A'; records.set('tenantSettings/one/config/attendanceConfig',{enableQrScan:false,enablePinCode:false});
  assert.equal((await call('scan',payload,{uid:'crew'})).status,403);
  assert.equal((await call('clock',{crewCode:'1234'},{cookie:paired.cookie})).status,403);
  records.get('stores/a').isActive=false; assert.equal((await call('qr',{}, {cookie:paired.cookie})).status,403);
});

test('approved registration outlives the short pairing code; successful PIN uses fixed store and cooldown', async () => {
  const records = setup(); const paired = await pair(records);
  for (const [key,value] of records) if (key.startsWith('attendanceKioskPairings/')) value.expiresAt={toMillis:()=>0};
  assert.equal((await call('pairStatus',{}, {cookie:paired.cookie})).body.status,'ACTIVE');
  const pin = await call('clock',{crewCode:'1234',outletId:'B'}, {cookie:paired.cookie}); assert.equal(pin.status,200); assert.equal(pin.body.type,'CHECK_IN');
  const log = [...records].find(([k])=>k.startsWith('attendanceLogs/'))[1]; assert.equal(log.outletId,'A'); assert.equal(log.method,'PIN');
  assert.equal((await call('clock',{crewCode:'1234'}, {cookie:paired.cookie})).status,429);
});
test('tenant membership revocation, keypad allow-list and inactive staff block attendance', async () => {
  const records=setup();const paired=await pair(records);const qr=await call('qr',{}, {cookie:paired.cookie});const payload=JSON.parse(qr.body.payload);
  records.get('tenantMemberships/one_crew').active=false;
  assert.equal((await call('scan',payload,{uid:'crew'})).status,403);
  records.set('tenantSettings/one/config/attendanceConfig',{permittedPinCrewIds:['someone-else']});
  assert.equal((await call('clock',{crewCode:'1234'},{cookie:paired.cookie})).status,403);
  records.get('crew/profile').active=false;
  assert.equal((await call('clock',{crewCode:'1234'},{cookie:paired.cookie})).status,401);
});
