# Store attendance tablets

## Setup

1. On the store tablet, open the business kiosk link (Launch Kiosk). Choose Get pairing code.
2. In the owner or administrator account, open Attendance → Attendance tablets.
3. Enter the tablet's 12-character code, a descriptive name, and its store. Approve within five minutes.
4. The tablet detects approval automatically within 15 seconds. It keeps its assigned store across reloads.
5. Revoke a lost/replaced tablet from Attendance tablets. Pair a replacement with a new code. To change stores, revoke and pair again.

An approval has no scheduled database expiry. The secure browser cookie renews on each active connection, with the browser's 400-day persistence limit. Clearing browser data, an expired cookie, private browsing or browser storage cleanup requires pairing again. Pairing controls the approved browser, not physical location; moving the tablet or copying its browser profile remains a device-management concern. Use HTTPS and a dedicated browser profile. Manager credentials alone cannot pair a device.

## Implementation

`/api/kiosk-attendance` handles pairing, owner management, tablet config, QR issuance, authenticated crew scans and PIN clocking. The device credential is a Secure, HttpOnly, SameSite=Strict, host-only cookie. Only its SHA-256 digest is stored as the device document key. Pairing codes are single-use and expire after five minutes. Owner identity and business membership are validated by Firebase Admin. Pairing creation, approval attempts and PIN attempts have persistent rate limits.

An approved device requests an opaque 30-second QR ticket every 15 seconds. One ticket per device is stored, so a refresh invalidates the previous ticket and storage stays bounded. QR images render locally. No QR payload goes to an external image generator. Scans require a Firebase identity and check active device, tenant, active store, employee assignment, attendance settings and ticket on the server. Attendance is recorded transactionally with cooldown and existing 14-hour check-in/last-checkout behavior. PIN follows the same device/store enforcement and preserves configured employee restrictions. Revocation invalidates already displayed tickets. No client-supplied outlet or attendance type is trusted.

Device, pairing, audit and rate-limit collections are denied to direct client reads and writes. Crew and manager direct attendance creation/update are denied; capture must use the endpoint. Attendance viewing and the existing authorized delete operation remain available. Audit records identify who approved/revoked each tablet. No biometric data is collected.

## Release and acceptance

This feature requires a coordinated API/UI, Firestore rules and index release. Deploy the production rules and indexes from this reviewed branch to `order-accuracy-ce844`; use `firestore.sandbox.rules` and sandbox indexes only for `nekopulse-5db8e`. Wait for the tenant/crew/timestamp index to be Ready. Existing unpaired kiosks will require owner approval. Old app clients cannot clock once the new rules are active, so users must refresh their apps. Do not claim enforcement if only the frontend is deployed. In the short transition, update the UI/API, then rules, and verify both before announcing completion.

Use synthetic sandbox staff for acceptance: pair an approved tablet; scan a valid QR; verify PIN; reject an unpaired second browser; reject manager approval, expired/reused codes, foreign tenants/stores; revoke and confirm old QR plus PIN fail. Verify attendance rules using the Firebase emulator and an actual sandbox browser before production. Existing modified working checkout was preserved.

Checks: `npm run test:tablets`, `npm run test:late-leave`, `npm run lint`, `npm run build`, `git diff --check`. Endpoint tests use a synthetic Firestore/Auth double and do not establish browser or deployed-rule acceptance. No production attendance is written by these tests.
