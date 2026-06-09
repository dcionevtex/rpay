import type { ServiceContext } from '@vtex/api'

const BUCKET = 'authorizations'

export async function payHandler(
  ctx: ServiceContext,
  next: () => Promise<void>
) {
  try {
    //  Read paymentId safely
    const rawQuery = (ctx.request as any)?.query ?? {}
    const paymentId = String(
      rawQuery.paymentId || (ctx.query as any)?.paymentId || ''
    ).trim()

    if (!paymentId) {
      ctx.status = 400
      ctx.body = 'Missing paymentId'
      return
    }

    console.info('[pay] paymentId:', paymentId)

    //  Load authorization data
    const data = await ctx.clients.vbase.getJSON<any>(BUCKET, paymentId, true)

    if (!data) {
      ctx.status = 404
      ctx.body = `Payment not found in VBase (bucket=${BUCKET}, key=${paymentId})`
      return
    }

    if (!data.razorpayOrderId) {
      ctx.status = 500
      ctx.body = `Missing razorpayOrderId for paymentId=${paymentId}`
      return
    }

    // Read Razorpay public key
    const keyId = String(data.razorPay?.keyId || '').trim()
    if (!keyId) {
      ctx.status = 500
      ctx.body = `Missing Razorpay keyId for paymentId=${paymentId}`
      return
    }

    //  Amount + currency (CRITICAL)
    const amount = Number(data.amount)
    if (!amount || amount <= 0) {
      ctx.status = 500
      ctx.body = `Invalid amountSmallestUnit (${amount}) for paymentId=${paymentId}`
      return
    }

    const currency = String(data.currency || 'INR')
    const orderId = String(data.razorpayOrderId)

    // Confirm endpoint — absolute URL using the request host to preserve account context
    const reqHost = ctx.request.get('host') || `${ctx.vtex.account}.myvtex.com`
    const confirmUrl = `https://${reqHost}/_v/alraisholdingb2bcoffeesooq.razorpay/confirm`

    ctx.set('Content-Type', 'text/html; charset=utf-8')
    ctx.status = 200
    
    // HTML + Razorpay Checkout
    ctx.body = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Pay with Razorpay</title>
    <script src="https://checkout.razorpay.com/v1/checkout.js"></script>
  </head>
  <body style="background:#f5f5f5;font-family:sans-serif">
    <p>Opening Razorpay…</p>

    <script>
      (function () {
        function fail(msg, obj) {
          console.error(msg, obj || "");
          document.body.innerHTML =
            "<pre style='background:#111;color:#fff;padding:16px;white-space:pre-wrap'>" +
            msg + "\\n" + (obj ? JSON.stringify(obj, null, 2) : "") +
            "</pre>";
        }

        if (!window.Razorpay) {
          fail("Razorpay checkout.js failed to load");
          return;
        }

        var options = {
          key: ${JSON.stringify(keyId)},
          amount: ${JSON.stringify(amount)},
          currency: ${JSON.stringify(currency)},
          order_id: ${JSON.stringify(orderId)},
          name: "Razorpay",
          description: "Order Payment",
          handler: function (resp) {
            fetch(${JSON.stringify(confirmUrl)}, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                paymentId: ${JSON.stringify(paymentId)},
                razorpay_payment_id: resp.razorpay_payment_id,
                razorpay_order_id: resp.razorpay_order_id,
                razorpay_signature: resp.razorpay_signature,
                response:resp
              })
            })
            .then(async function (r) {
              if (!r.ok) {
                const t = await r.text();
                fail("Confirm failed: " + r.status, t);
                return;
              }
              window.location.href = ${JSON.stringify(data.returnUrl || '/')};
            })
            .catch(function (e) {
              fail("Confirm request error", String(e));
            });
          },
          modal: {
            ondismiss: function () {
              fail("Checkout closed by user");
            }
          }
        };

        var rzp = new Razorpay(options);

        rzp.on('payment.failed', function (resp) {
          fail("Payment failed event", resp);
        });

        setTimeout(function () {
          try {
            rzp.open();
          } catch (e) {
            fail("rzp.open() crashed", String(e));
          }
        }, 200);
      })();
    </script>
  </body>
</html>`

    await next()
  } catch (err) {
    console.error('[pay] error', err?.message || err, err)
    ctx.status = 500
    ctx.body = `PAY ROUTE ERROR: ${err?.message || String(err)}`
  }
}
