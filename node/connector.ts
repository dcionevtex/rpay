import {
  AuthorizationRequest,
  AuthorizationResponse,
  Authorizations,
  CancellationRequest,
  CancellationResponse,
  Cancellations,
  PaymentProvider,
  RefundRequest,
  RefundResponse,
  Refunds,
  SettlementRequest,
  SettlementResponse,
  Settlements,
} from '@vtex/payment-provider'
import { VBase } from '@vtex/api'

import { RazorpayClient } from './razorpay-client'
import { executeAuthorization } from './flow'

const authorizationsBucket = 'authorizations'
const persistAuthorizationResponse = async (
  vbase: VBase,
  resp: AuthorizationResponse
) => vbase.saveJSON(authorizationsBucket, resp.paymentId, resp)

const getPersistedAuthorizationResponse = async (
  vbase: VBase,
  paymentId: string
) =>
  vbase.getJSON<AuthorizationResponse | undefined>(
    authorizationsBucket,
    paymentId,
    true
  )

interface RazorpayCredentials {
  keyId: string
  keySecret: string
  currency?: string
}

/**
 * Reads Razorpay credentials from:
 * 1) merchantSettings array (VTEX passes credentials here)
 * 2) App Key / App Token from PaymentProvider (recommended for IO connectors)
 * 3) Custom fields (Client ID / Secret Token) configured in the affiliation
 */
const getCredentials = (request: any, provider: PaymentProvider): RazorpayCredentials => {
  let keyId = ''
  let keySecret = ''
  
  // 1) From merchantSettings array (VTEX passes credentials here in production)
  const merchantSettings = request.merchantSettings || []
  if (merchantSettings && merchantSettings.length > 0) {
    for (const setting of merchantSettings) {
      if (setting && setting.name) {
        const name = setting.name.toLowerCase().trim()
        const value = (setting.value || '').trim()
        
        if (name === 'client id' || name === 'clientid' || name === 'key id') {
          keyId = value
        }
        if (name === 'secret token' || name === 'secrettoken' || name === 'key secret') {
          // Accept the value even if it looks masked - VTEX might pass actual value
          // The "*****" in logs is just masking for display
          keySecret = value
        }
      }
    }
  }

  // 2) From App Key / App Token (PaymentProvider properties - IO connectors best practice)
  if (!keyId || !keySecret) {
    // Access appKey and appToken directly from PaymentProvider
    const appKey = (provider as any).appKey || ''
    const appToken = (provider as any).appToken || ''
    
    if (appKey && appKey.trim()) {
      keyId = appKey.trim()
    }
    if (appToken && appToken.trim()) {
      keySecret = appToken.trim()
    }
  }

  // 3) Fallback: From custom fields in the affiliation configuration
  if (!keyId || !keySecret) {
    const customFields = request.customFields || {}
    keyId = keyId || (customFields['Client ID'] || customFields['clientId'] || customFields['keyId'] || customFields['Key ID'] || '').trim()
    keySecret = keySecret || (customFields['Secret Token'] || customFields['secretToken'] || customFields['keySecret'] || customFields['Key Secret'] || '').trim()
  }

  // 4) Fallback: From request headers
  if (!keyId || !keySecret) {
    const headers = (provider as any).context?.request?.headers || {}
    keyId = keyId || headers['x-provider-api-appkey'] || headers['x-vtex-api-appkey'] || ''
    keySecret = keySecret || headers['x-provider-api-apptoken'] || headers['x-vtex-api-apptoken'] || ''
  }

  // Use payment currency from request (e.g., "AED") instead of configured currency
  const currency = request.currency || 'INR'

  // Debug logging (remove in production)
  if (!keyId || !keySecret) {
    const debugInfo = {
      hasMerchantSettings: !!request.merchantSettings,
      merchantSettingsCount: request.merchantSettings?.length || 0,
      merchantSettingsNames: request.merchantSettings?.map((s: any) => s?.name) || [],
      keyIdFound: !!keyId,
      keySecretFound: !!keySecret,
      keyIdLength: keyId.length,
      keySecretLength: keySecret.length,
      hasAppKey: !!(provider as any).appKey,
      hasAppToken: !!(provider as any).appToken,
      hasCustomFields: !!request.customFields,
    }
    console.error('Razorpay credentials debug:', JSON.stringify(debugInfo, null, 2))
    console.error('MerchantSettings:', JSON.stringify(request.merchantSettings, null, 2))
  }

  if (!keyId || !keySecret) {
    throw new Error(
      'Razorpay credentials (Client ID and Secret Token) are required. Please configure them in the payment provider settings.'
    )
  }

  return { keyId, keySecret, currency }
}

const convertAmountToSmallestUnit = (amount: number, currency: string): number => {
  // Razorpay amounts are in smallest currency unit (paise for INR, cents for USD, etc.)
  // VTEX amounts are typically in major currency units
  const currencyMultipliers: Record<string, number> = {
    INR: 100, // 1 INR = 100 paise
    USD: 100, // 1 USD = 100 cents
    EUR: 100, // 1 EUR = 100 cents
    GBP: 100, // 1 GBP = 100 pence
    AED: 100, // 1 AED = 100 fils
  }
  
  const multiplier = currencyMultipliers[currency.toUpperCase()] || 100
  return Math.round(amount * multiplier)
}


export default class Razorpay extends PaymentProvider {
  /**
   * Helper to get IOContext from PaymentProvider context
   * ExternalClient requires a full IOContext with all properties including tracing
   */
  private getIOContext(): any {
    // Create a proper IOContext object with all required properties
    // PaymentProvider context is ServiceContext which extends IOContext
    const ctx = this.context as any

    const vtex: any = ctx.vtex ?? {}
    return {
      ...vtex,
      tracing: vtex.tracing ?? { isTraceSampled: false },
    }

  }

  private async saveAndRetry(
    req: AuthorizationRequest,
    resp: AuthorizationResponse
  ) {
    await persistAuthorizationResponse(this.context.clients.vbase, resp)
    this.callback(req, resp)
  }

  public async authorize(authorization: AuthorizationRequest): Promise<AuthorizationResponse> {
    // Keep test suite behaviour if you want
    if (this.isTestSuite) {
      const persisted = await getPersistedAuthorizationResponse(this.context.clients.vbase, authorization.paymentId)
      if (persisted) return persisted
  
      return executeAuthorization(authorization, response =>
        this.saveAndRetry(authorization, response)
      )
    }
  
    try {
      const stored = await this.context.clients.vbase.getJSON<any>(authorizationsBucket, `${authorization.paymentId}`, true)
      
      if (stored?.razorpayPaymentId) {
        return Authorizations.approve(authorization, {
          authorizationId: stored.razorpayPaymentId,
          nsu: stored.razorpayPaymentId,
          tid: stored.razorpayOrderId,
        })
      }
      const credentials = getCredentials(authorization, this)
      const razorpayClient = new RazorpayClient(this.getIOContext(), credentials)
  
      const currency = authorization.currency || credentials.currency || 'INR'
      const amount = convertAmountToSmallestUnit(authorization.value, currency)
  
      // 1) Create Razorpay order (this is correct)
      const order = await razorpayClient.createOrder({
        amount,
        currency,
        receipt: authorization.paymentId,
        payment_capture: 0, // keep manual capture if you want VTEX settle() to capture
        notes: {
          vtexOrderId: authorization.orderId,
          vtexPaymentId: authorization.paymentId,
          vtexTransactionId: (authorization as any).transactionId,
        },
      })
      // 2) Persist what you need for confirm/settle/refund
      const vBase : VBase = this.context.clients.vbase
      await vBase.saveJSON(authorizationsBucket, `${authorization.paymentId}`,{
        paymentId: authorization.paymentId,
        transactionId: (authorization as any).transactionId,
        vtexOrderId: authorization.orderId,
        value: authorization.value,
        currency,
        razorpayOrderId: order.id,     // order_...
        razorpayPaymentId: null,       // later: pay_...
        callbackUrl: (authorization as any).callbackUrl,
        returnUrl: (authorization as any).returnUrl,
        createdAt: Date.now(),
        razorPay:credentials,
        amount
      })
      console.log(order,"order");
      // 3) Return PENDING with paymentUrl pointing to the installing account's domain
      const vtex = (this.context as any).vtex ?? {}
      const account: string = vtex.account
      const workspace: string = vtex.workspace
      const host = workspace && workspace !== 'master'
        ? `${workspace}--${account}.myvtex.com`
        : `${account}.myvtex.com`
      const paymentUrl = `https://${host}/_v/alraisholdingb2bcoffeesooq.razorpay/pay?paymentId=${encodeURIComponent(
        authorization.paymentId
      )}`
      
      return Authorizations.pending(authorization, {
        tid: order.id,
        delayToCancel: 15 * 60 * 1000,
        paymentUrl
        
      } as any)
    } catch (error) {
      console.log(error);
      
      console.error('Razorpay authorization error', {
        message: error?.message || String(error),
        paymentId: authorization.paymentId,
      })
  
      return Authorizations.deny(authorization, {
        tid: authorization.paymentId,
        message: error?.message || 'Authorization failed',
      })
    }
  }
  

  public async cancel(
    cancellation: CancellationRequest
  ): Promise<CancellationResponse> {
    if (this.isTestSuite) {
      return Cancellations.approve(cancellation, {
        cancellationId: `cancel_${cancellation.paymentId}`,
      })
    }

    try {
      // Get the original authorization to retrieve Razorpay payment ID
      const persistedAuth = await getPersistedAuthorizationResponse(
        this.context.clients.vbase,
        cancellation.paymentId
      )

      if (!persistedAuth || !persistedAuth.tid) {
        throw new Error('Original authorization not found')
      }

      // Get credentials from cancellation request
      const credentials = getCredentials(cancellation as any, this)
      const razorpayClient = new RazorpayClient(this.getIOContext(), credentials)

      // Cancel the payment in Razorpay
      await razorpayClient.cancelPayment(persistedAuth.tid)

      return Cancellations.approve(cancellation, {
        cancellationId: `cancel_${cancellation.paymentId}`,
      })
    } catch (error) {
      console.error('Razorpay cancellation error', {
        message: error instanceof Error ? error.message : String(error),
        paymentId: cancellation.paymentId,
      })

      return Cancellations.deny(cancellation, {
        message: error.message || 'Cancellation failed',
      })
    }
  }

  public async refund(refund: RefundRequest): Promise<RefundResponse> {
    if (this.isTestSuite) {
      return Refunds.deny(refund)
    }

    try {
      // Get the original authorization to retrieve Razorpay payment ID
      const persistedAuth = await getPersistedAuthorizationResponse(
        this.context.clients.vbase,
        refund.paymentId
      )

      if (!persistedAuth || !persistedAuth.tid) {
        throw new Error('Original authorization not found')
      }

      // Get credentials from refund request
      const credentials = getCredentials(refund as any, this)
      const razorpayClient = new RazorpayClient(this.getIOContext(), credentials)

      const refundAmount = convertAmountToSmallestUnit(
        refund.value,
        credentials.currency || 'INR'
      )

      // Create refund in Razorpay
      const razorpayRefund = await razorpayClient.createRefund(
        persistedAuth.tid,
        {
          amount: refundAmount,
          speed: 'optimum',
          notes: {
            paymentId: refund.paymentId,
          },
        }
      )

      if (razorpayRefund.status === 'processed') {
        return Refunds.approve(refund, {
          refundId: razorpayRefund.id,
        })
      } else {
        // Refund is processing, return manual for retry
        return Refunds.manual(refund)
      }
    } catch (error) {
      console.error('Razorpay refund error', {
        message: error instanceof Error ? error.message : String(error),
        paymentId: refund.paymentId,
      })

      return Refunds.deny(refund, {
        message: error.message || 'Refund failed',
      })
    }
  }

  public async settle(
    settlement : SettlementRequest
  ): Promise<SettlementResponse> {
    
    if (this.isTestSuite) {
      return Settlements.deny(settlement)
    }

    try {
      // Get the original authorization to retrieve Razorpay payment ID
      const persistedAuth = await getPersistedAuthorizationResponse(
        this.context.clients.vbase,
        settlement.paymentId
      )
      
      if (!persistedAuth || !persistedAuth.tid) {
        throw new Error('Original authorization not found')
      }

      // Get credentials from settlement request
      const credentials = getCredentials(settlement as any, this)
      let context =this.getIOContext()
      const razorpayClient = new RazorpayClient(context, credentials)

      const captureAmount = convertAmountToSmallestUnit(
        settlement.value,
        credentials.currency || 'INR'
      )
      // Capture the payment in Razorpay
      const capturedPayment = await razorpayClient.capturePayment(
        persistedAuth.tid,
        {
          amount: captureAmount,
          currency: credentials.currency || 'INR',
        }
      )
      const settleId = capturedPayment?.id

      if (capturedPayment?.captured && capturedPayment?.status === 'captured' && typeof settleId === 'string' && settleId.trim()) {
        return Settlements.approve(settlement, { settleId })
      }
      
      return Settlements.deny(settlement, {
        message: `Capture failed or missing settleId. status=${capturedPayment?.status} captured=${capturedPayment?.captured} id=${String(settleId)}`,
      })
    } catch (error) {
      console.error('Razorpay settlement error', {
        message: error instanceof Error ? error.message : String(error),
        paymentId: settlement.paymentId,
      })

      return Settlements.deny(settlement, {
        message: error.message || 'Settlement failed',
      })
    }
  }

  public inbound: undefined
}
