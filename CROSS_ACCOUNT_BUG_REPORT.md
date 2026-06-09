# Bug Report: Cross-Account VBase Error in Razorpay Payment Connector

**App:** `alraisholdingb2bcoffeesooq.razorpay` v2.0.0  
**Reported by:** VTEX Solutions Engineering  
**Severity:** Critical — payment flow completely broken when connector is installed in any account other than the vendor account  

---

## Summary

The connector works correctly when running inside the vendor's own account (`alraisholdingb2bcoffeesooq`). When installed in a different account (e.g., `alraisholdingb2ccoffeesooq`), a VBase cross-account permission error occurs during the payment redirect flow. The root cause is three hardcoded references to the vendor's account name in runtime code, causing the payment page and confirm handler to execute in the wrong account context.

---

## How the Payment Flow Breaks

The VTEX payment provider flow for this connector has four steps:

```
1. VTEX Gateway → authorize()       [runs in installing account context]
2. Shopper browser → /pay page      [context depends on which domain serves it]
3. Razorpay SDK → /confirm route    [runs in same domain as /pay page]
4. VTEX Gateway → settle()          [runs in installing account context]
```

The problem happens between steps 1 and 2.

**Step 1** — `authorize()` executes in the installing account's IO context (e.g., `alraisholdingb2ccoffeesooq`). It writes the authorization record — including the Razorpay order ID and credentials — to VBase. VBase namespaces this write to:

```
alraisholdingb2ccoffeesooq / alraisholdingb2bcoffeesooq.razorpay / authorizations / {paymentId}
```

**Step 2** — `authorize()` returns a `paymentUrl` to VTEX Checkout. This value is hardcoded as:

```
/_v/alraisholdingb2bcoffeesooq.razorpay/pay?paymentId=...
```

VTEX Checkout resolves this relative path against the vendor's store domain — `alraisholdingb2bcoffeesooq.myvtex.com` — not the installing account's domain. The `/pay` route handler then executes in the **vendor's** IO context (`alraisholdingb2bcoffeesooq`). Its VBase read targets:

```
alraisholdingb2bcoffeesooq / alraisholdingb2bcoffeesooq.razorpay / authorizations / {paymentId}
```

This namespace does not contain the record written in step 1. The route returns a 404 or a VBase permission error referencing `alraisholdingb2bcoffeesooq`.

**Steps 3 and 4** — Even if the pay page partially loads, `confirm` runs in the same wrong context, and any data it writes back to VBase is in the vendor's namespace. When `settle()` later runs in the installing account's context, it reads from the installing account's VBase namespace — and finds stale or missing data.

When the vendor runs the connector in their own account (`alraisholdingb2bcoffeesooq`), both `authorize()` and the `/pay` route execute in the same account context, so VBase reads and writes are consistent and the flow succeeds.

---

## Root Cause: Three Hardcoded Vendor Account References

### Issue 1 — `node/connector.ts` line 230 (Primary cause)

```typescript
// BROKEN: hardcoded vendor name in URL
const paymentUrl = `/_v/alraisholdingb2bcoffeesooq.razorpay/pay?paymentId=${encodeURIComponent(
  authorization.paymentId
)}`
```

This is the `paymentUrl` returned to VTEX Checkout after `authorize()` completes. VTEX uses this to redirect the shopper. Because the path prefix `/_v/alraisholdingb2bcoffeesooq.razorpay/` identifies the vendor's app, VTEX constructs the full redirect URL against the vendor's store domain, not the installing account's domain.

**Fix:** Build an absolute URL using the installing account from the IO context.

```typescript
// FIXED: dynamic domain based on the installing account
const vtex = (this.context as any).vtex ?? {}
const account: string = vtex.account
const workspace: string = vtex.workspace
const host = workspace && workspace !== 'master'
  ? `${workspace}--${account}.myvtex.com`
  : `${account}.myvtex.com`

const paymentUrl = `https://${host}/_v/alraisholdingb2bcoffeesooq.razorpay/pay?paymentId=${encodeURIComponent(
  authorization.paymentId
)}`
```

`ctx.vtex.account` in a VTEX IO service context is always the account that the app is currently serving — the installing account, not the vendor account. Using it here ensures the shopper's browser is sent to the correct store domain, so all subsequent route handlers execute with the correct account context and VBase namespace.

---

### Issue 2 — `node/routes/pay.ts` line 59 (Cascading problem)

```typescript
// BROKEN: hardcoded vendor name
const confirmUrl = `/_v/alraisholdingb2bcoffeesooq.razorpay/confirm`
```

This URL is embedded in the HTML page served by the `/pay` route and used by the Razorpay checkout SDK to POST the payment result. The browser resolves this relative URL against the page's current origin. If the `/pay` page was loaded from the vendor's domain (due to Issue 1), this confirm POST also goes to the vendor's domain — consistent with the wrong account context.

After fixing Issue 1, the `/pay` page is served from the correct store domain. The relative URL then resolves correctly. However, making this URL explicitly absolute removes the dependency on page origin resolution and prevents the same regression in future changes.

**Fix:** Use the request host from context.

```typescript
// FIXED: absolute URL built from request context
const reqHost = ctx.request.get('host') || `${ctx.vtex.account}.myvtex.com`
const confirmUrl = `https://${reqHost}/_v/alraisholdingb2bcoffeesooq.razorpay/confirm`
```

---

### Issue 3 — `node/service.json` lines 6 and 10 (Structural note, not the runtime cause)

```json
"path": "/_v/alraisholdingb2bcoffeesooq.razorpay/pay"
"path": "/_v/alraisholdingb2bcoffeesooq.razorpay/confirm"
```

These route definitions use the vendor name as the path prefix, which is the correct VTEX IO convention for public routes — the `/_v/{vendor}.{app}/` format is required by the platform. These paths do not need to change. The issue is not the path definition itself but how the URLs that reference these paths are constructed at runtime (Issues 1 and 2 above).

---

## Additional Risk: Credentials Stored in VBase

The connector currently persists the Razorpay API credentials (`keyId` and `keySecret`) inside the VBase authorization record:

```typescript
// connector.ts, inside authorize()
await vBase.saveJSON(authorizationsBucket, `${authorization.paymentId}`, {
  ...
  razorPay: credentials,  // keyId + keySecret stored here
})
```

The `confirm` route reads these back to verify the Razorpay webhook signature:

```typescript
// routes/confirm.ts
const keySecret = data.razorPay?.keySecret
```

While fixing Issues 1 and 2 resolves the VBase namespace mismatch so that the record is found correctly, storing credentials in VBase is a security concern independent of the bug. If VBase data is ever exposed or mishandled, the Razorpay API keys would be compromised. The recommended approach is to re-read credentials from `merchantSettings` or `customFields` at the time of the confirm request, not from VBase. This is a separate improvement and does not block the bug fix.

---

## Files to Change

| File | Line | Change |
|------|------|--------|
| `node/connector.ts` | 230 | Replace relative `paymentUrl` with absolute URL using `this.context.vtex.account` and `this.context.vtex.workspace` |
| `node/routes/pay.ts` | 59 | Replace relative `confirmUrl` with absolute URL using `ctx.request.get('host')` |

No changes required to `manifest.json`, `service.json`, or `paymentProvider/configuration.json`.

---

## Why It Worked on the Vendor Account

When the vendor installs and tests the connector in their own account (`alraisholdingb2bcoffeesooq`):

- `authorize()` writes VBase data in the vendor's namespace
- The hardcoded `paymentUrl` resolves to the vendor's domain
- `/pay` and `/confirm` routes execute in the vendor's account context
- VBase reads find the data written by `authorize()`

All four steps share the same account context, so the namespace is consistent. The bug only surfaces when a different account installs the connector.

---

## Reproduction Steps

1. Install `alraisholdingb2bcoffeesooq.razorpay` in a second account (e.g., `alraisholdingb2ccoffeesooq`)
2. Configure Razorpay credentials in the payment affiliation
3. Place a test order and proceed to checkout
4. Observe the VBase error on the `/pay` redirect — the error message will reference `alraisholdingb2bcoffeesooq` as the account the system attempted to read from
5. Confirm with logs: the `authorize()` log shows account `alraisholdingb2ccoffeesooq`; the `/pay` route log shows account `alraisholdingb2bcoffeesooq`

---

## Fix Verification

After applying the fix:

1. `authorize()` runs in `alraisholdingb2ccoffeesooq` context → VBase write to B2C namespace ✓
2. `paymentUrl` points to `https://alraisholdingb2ccoffeesooq.myvtex.com/_v/alraisholdingb2bcoffeesooq.razorpay/pay` ✓
3. `/pay` route runs in `alraisholdingb2ccoffeesooq` context → VBase read from B2C namespace → record found ✓
4. `/confirm` POST goes to `alraisholdingb2ccoffeesooq.myvtex.com` → runs in B2C context → VBase write to B2C namespace ✓
5. `settle()` runs in B2C context → VBase read from B2C namespace → `razorpayPaymentId` found → capture succeeds ✓
