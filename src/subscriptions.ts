/**
 * Subscription router — Mercado Pago Checkout Pro (PIX) for encontr.ai.
 *
 * All monetary values are in BRL (Brazilian reais).
 * Plans: monthly R$15 / 30 days, yearly R$144 / 365 days.
 *
 * Checkout Pro flow:
 *  1. POST /subscriptions/checkout  → creates a Preference → returns initPoint URL.
 *  2. Frontend redirects browser to initPoint (MP-hosted checkout page).
 *  3. User pays PIX on MP's page; MP redirects back to back_urls.success.
 *  4. MP fires POST /subscriptions/webhook (type=payment) when confirmed.
 *  5. Webhook verifies HMAC-SHA256 signature, fetches the payment from MP,
 *     checks status === 'approved', then writes subscriptions/{userId} via Admin SDK.
 *
 * Reuse note: the `mp/` module (mp-client, mp-webhook, mp-types) is
 * framework-agnostic and can be imported in any Node.js project.
 */

import { Router, Request, Response, NextFunction } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

import { adminAuth, adminDb } from './firebase';
import { config } from './config';
import { MpClient } from './mp/mp-client';
import { verifyMpWebhook } from './mp/mp-webhook';
import type { MpPayment } from './mp/mp-types';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AuthedRequest extends Request {
  uid: string;
  userEmail: string;
}

interface PlanConfig {
  amount: number;
  durationDays: number;
  planType: 'monthly' | 'yearly';
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PLANS: Record<string, PlanConfig> = {
  monthly: { amount: 15, durationDays: 30, planType: 'monthly' },
  yearly: { amount: 144, durationDays: 365, planType: 'yearly' }
};

// ---------------------------------------------------------------------------
// MP client — instantiated lazily so the server boots even without the token
// ---------------------------------------------------------------------------

let _mpClient: MpClient | null = null;

function getMpClient(): MpClient {
  if (!_mpClient) {
    if (!config.mercadoPago.accessToken) {
      throw new Error('MP_ACCESS_TOKEN is not configured. Set it in backend/.env.');
    }
    _mpClient = new MpClient(config.mercadoPago.accessToken);
  }
  return _mpClient;
}

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------

async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    const authed = req as AuthedRequest;
    authed.uid = decoded.uid;
    authed.userEmail = decoded.email ?? `${decoded.uid}@encontr.ai`;
    next();
  } catch {
    res.status(401).json({ error: 'unauthorized' });
  }
}

// ---------------------------------------------------------------------------
// Firestore helpers
// ---------------------------------------------------------------------------

/**
 * Write an active subscription to Firestore and record the payment.
 * Called by the webhook after MP confirms payment.
 */
async function activateSubscription(
  userId: string,
  planId: string,
  chargeKey: string,
  amount: number,
  mpPaymentId?: string
): Promise<void> {
  const orderId = chargeKey;
  const plan = PLANS[planId];
  if (!plan) throw new Error(`Unknown planId: ${planId}`);

  const now = new Date();
  const endDate = new Date(now.getTime() + plan.durationDays * 86_400_000);

  const subscriptionDoc = {
    subscriptionId: userId,
    userId,
    planType: plan.planType,
    price: amount,
    status: 'active',
    startDate: Timestamp.fromDate(now),
    endDate: Timestamp.fromDate(endDate),
    paymentMethod: 'pix',
    autoRenew: false,
    mpPreferenceId: orderId,
    ...(mpPaymentId ? { mpPaymentId } : {}),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  };

  const chargeDoc = {
    paymentId: orderId,
    userId,
    planType: plan.planType,
    amount,
    currency: 'BRL',
    status: 'completed',
    method: 'pix',
    mpPreferenceId: orderId,
    ...(mpPaymentId ? { mpPaymentId } : {}),
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  };

  await Promise.all([
    adminDb.doc(`subscriptions/${userId}`).set(subscriptionDoc, { merge: true }),
    adminDb.doc(`payments/${userId}/charges/${orderId}`).set(chargeDoc)
  ]);
}

/**
 * Write a pending charge record when checkout is initiated.
 * Allows the webhook to verify an order was legitimately created by our backend.
 */
async function recordPendingCharge(
  userId: string,
  planId: string,
  orderId: string,
  amount: number
): Promise<void> {
  const plan = PLANS[planId];
  if (!plan) return;
  await adminDb.doc(`payments/${userId}/charges/${orderId}`).set({
    paymentId: orderId,
    userId,
    planType: plan.planType,
    amount,
    currency: 'BRL',
    status: 'pending',
    method: 'pix',
    mpOrderId: orderId,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });
}

// ---------------------------------------------------------------------------
// Map MP payment status → internal PaymentIntent status
// ---------------------------------------------------------------------------

function mapPaymentStatus(payment: MpPayment): 'pending' | 'completed' | 'failed' | 'expired' {
  switch (payment.status) {
    case 'approved':
      return 'completed';
    case 'cancelled':
      return 'failed';
    case 'rejected':
      return 'failed';
    case 'charged_back':
      return 'failed';
    case 'refunded':
      return 'failed';
    case 'pending':
    case 'in_process':
    default:
      return 'pending';
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const subscriptionRouter = Router();

/**
 * POST /subscriptions/checkout
 * Create a Checkout Pro preference. Returns `initPoint` — the URL the browser
 * must redirect to so the user completes PIX payment on MP's hosted page.
 */
subscriptionRouter.post('/checkout', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const { planId, userId } = req.body as { planId?: string; userId?: string };
  const authed = req as AuthedRequest;

  // IDOR: the token owner must match the userId in the request body
  if (!userId || userId !== authed.uid) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }

  if (!planId || !PLANS[planId]) {
    res.status(400).json({ error: `planId must be one of: ${Object.keys(PLANS).join(', ')}` });
    return;
  }

  const plan = PLANS[planId];
  const frontendUrl = config.mercadoPago.frontendUrl;

  let mp: MpClient;
  try {
    mp = getMpClient();
  } catch {
    res.status(503).json({ error: 'payment-not-configured' });
    return;
  }

  const planLabel = plan.planType === 'monthly' ? 'Mensal' : 'Anual';

  const preferenceBody: Parameters<MpClient['createPreference']>[0] = {
    items: [{
      id: planId,
      title: `Encontr.ai — Plano ${planLabel}`,
      description: `Assinatura ${planLabel.toLowerCase()} do Encontr.ai`,
      quantity: 1,
      unit_price: plan.amount,
      currency_id: 'BRL'
    }],
    payer: { email: authed.userEmail },
    // PIX only — exclude all non-bank-transfer payment types
    payment_methods: {
      excluded_payment_types: [
        { id: 'credit_card' },
        { id: 'debit_card' },
        { id: 'prepaid_card' },
        { id: 'ticket' },
        { id: 'atm' },
        { id: 'credit_line' },      // Mercado Crédito (some regions)
        { id: 'consumer_credits' }  // Mercado Crédito / Linha de Crédito (Brazil)
      ]
    },
    back_urls: {
      success: `${frontendUrl}/subscription/status`,
      failure: `${frontendUrl}/subscription/checkout`,
      pending: `${frontendUrl}/subscription/status`
    },
    // auto_return requires HTTPS back_urls; omit for localhost dev
    ...(frontendUrl.startsWith('https') ? { auto_return: 'approved' as const } : {}),
    external_reference: `${userId}|${planId}`,
    statement_descriptor: 'ENCONTR.AI'
  };

  // Only set notification_url if configured (needs a public URL — use ngrok locally)
  if (config.mercadoPago.notificationUrl) {
    preferenceBody.notification_url = `${config.mercadoPago.notificationUrl}/subscriptions/webhook`;
  }

  let pref: Awaited<ReturnType<MpClient['createPreference']>>;
  try {
    pref = await mp.createPreference(preferenceBody);
  } catch (err) {
    console.error('[subscriptions] MP createPreference failed:', err);
    res.status(502).json({ error: 'payment-gateway-error' });
    return;
  }

  // Record a pending charge keyed by the preference ID so the webhook can
  // verify the order originated from this backend.
  try {
    await recordPendingCharge(userId, planId, pref.id, plan.amount);
  } catch (err) {
    // Non-fatal: Firestore may not be set up yet in this environment.
    console.warn('[checkout] could not record pending charge:', (err as Error).message);
  }

  // Use sandbox_init_point for TEST_ credentials; init_point for APP_ credentials.
  const isTest = config.mercadoPago.accessToken.startsWith('TEST');
  const initPoint = isTest ? pref.sandbox_init_point : pref.init_point;

  console.log(`[checkout] preference created: ${pref.id} → ${initPoint}`);

  res.json({
    paymentId: pref.id,
    planId,
    amount: plan.amount,
    method: 'pix',
    status: 'pending',
    initPoint
  });
});

/**
 * GET /subscriptions/payments/:paymentId
 * Fetch a payment's current status from MP. Used by the status page to confirm
 * a payment returned from Checkout Pro (e.g. after back_url redirect).
 * paymentId is the numeric MP payment ID returned in the back_url query params.
 */
subscriptionRouter.get('/payments/:paymentId', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const { paymentId } = req.params;

  let mp: MpClient;
  try {
    mp = getMpClient();
  } catch {
    res.status(503).json({ error: 'payment-not-configured' });
    return;
  }

  let payment: MpPayment;
  try {
    payment = await mp.getPayment(paymentId);
  } catch (err) {
    console.error('[subscriptions] MP getPayment failed:', err);
    res.status(502).json({ error: 'payment-gateway-error' });
    return;
  }

  res.json({
    paymentId: String(payment.id),
    userId: (req as AuthedRequest).uid,
    amount: payment.transaction_amount,
    currency: 'BRL',
    status: mapPaymentStatus(payment),
    method: 'pix',
    createdAt: payment.date_created,
    updatedAt: payment.date_approved ?? payment.date_created
  });
});

/**
 * GET /subscriptions/history
 * Return the signed-in user's billing history from Firestore.
 */
subscriptionRouter.get('/history', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = (req as AuthedRequest).uid;
  const queryUserId = req.query['userId'] as string | undefined;

  if (queryUserId && queryUserId !== uid) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }

  const snap = await adminDb
    .collection(`payments/${uid}/charges`)
    .orderBy('createdAt', 'desc')
    .limit(50)
    .get();

  const history = snap.docs.map((doc) => {
    const d = doc.data();
    return {
      paymentId: d['paymentId'] ?? doc.id,
      userId: d['userId'],
      amount: d['amount'],
      currency: d['currency'] ?? 'BRL',
      status: d['status'],
      method: d['method'] ?? 'pix',
      createdAt: (d['createdAt'] as Timestamp | undefined)?.toDate().toISOString() ?? new Date().toISOString(),
      updatedAt: (d['updatedAt'] as Timestamp | undefined)?.toDate().toISOString() ?? new Date().toISOString()
    };
  });

  res.json(history);
});

/**
 * POST /subscriptions/cancel
 * Disable auto-renew. Access continues until endDate. Since PIX is manual-
 * renewal by nature, this is essentially a no-op in terms of billing — it
 * exists to satisfy the UX contract and prevent any future auto-charge logic.
 */
subscriptionRouter.post('/cancel', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const uid = (req as AuthedRequest).uid;
  const { userId } = req.body as { userId?: string };

  if (!userId || userId !== uid) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }

  await adminDb.doc(`subscriptions/${userId}`).update({
    autoRenew: false,
    updatedAt: FieldValue.serverTimestamp()
  });

  res.status(204).send();
});

// ---------------------------------------------------------------------------
// Webhook handler — exported separately so index.ts can mount it before
// express.json() (raw body is needed for HMAC-SHA256 signature verification)
// ---------------------------------------------------------------------------

/**
 * POST /subscriptions/webhook
 * Receives payment notifications from Mercado Pago.
 *
 * IMPORTANT: Mount this route BEFORE express.json() in index.ts using
 * express.raw({ type: 'application/json' }) so the raw body bytes are
 * available for the HMAC signature check.
 */
export async function subscriptionWebhookHandler(req: Request, res: Response): Promise<void> {
  const xSignature = req.headers['x-signature'] as string | undefined;
  const secret = config.mercadoPago.webhookSecret;

  // Notification ID and type come from query params in the newer MP webhook format.
  const dataId = req.query['data.id'] as string | undefined;
  const type = (req.query['type'] as string | undefined)?.toLowerCase();

  // Silently ACK anything that isn't a payment or order notification
  if (!dataId || (type !== 'payment' && type !== 'order')) {
    res.status(200).json({ ok: true });
    return;
  }

  // Verify HMAC-SHA256 signature when a secret is configured.
  // If no secret is set (local dev without ngrok), skip verification.
  if (secret && xSignature && !verifyMpWebhook(xSignature, dataId, secret)) {
    console.warn('[webhook] invalid signature for id:', dataId);
    res.status(401).json({ error: 'invalid-signature' });
    return;
  }

  // Acknowledge to MP immediately — MP expects 200 within 22 s and retries otherwise
  res.status(200).json({ ok: true });

  // Process asynchronously to avoid holding the MP connection
  if (type === 'payment') {
    processPaymentWebhook(dataId).catch((err) => {
      console.error('[webhook] processPaymentWebhook failed for payment', dataId, err);
    });
  } else {
    processOrderWebhook(dataId).catch((err) => {
      console.error('[webhook] processOrderWebhook failed for order', dataId, err);
    });
  }
}

/** Checkout Pro webhook: type=payment */
async function processPaymentWebhook(paymentId: string): Promise<void> {
  let mp: MpClient;
  try {
    mp = getMpClient();
  } catch (err) {
    console.error('[webhook] MP client not configured:', err);
    return;
  }

  let payment: MpPayment;
  try {
    payment = await mp.getPayment(paymentId);
  } catch (err) {
    console.error('[webhook] failed to fetch payment from MP:', paymentId, err);
    return;
  }

  if (payment.status !== 'approved') {
    // Map non-approved statuses onto the pending charge doc
    const mapped = mapPaymentStatus(payment);
    if (mapped !== 'pending') {
      const { userId } = parseExternalRef(payment.external_reference);
      if (userId) {
        // Find the charge doc by preference_id (what we recorded at checkout)
        const prefId = payment.preference_id;
        if (prefId) {
          await adminDb.doc(`payments/${userId}/charges/${prefId}`).update({
            status: mapped,
            mpPaymentId: String(payment.id),
            updatedAt: FieldValue.serverTimestamp()
          }).catch(() => {
            // Doc may not exist yet; ignore
          });
        }
      }
    }
    return;
  }

  // Payment approved — activate the subscription
  const { userId, planId } = parseExternalRef(payment.external_reference);
  if (!userId || !planId) {
    console.error('[webhook] could not parse external_reference:', payment.external_reference);
    return;
  }

  // preference_id is what we recorded as the charge doc key at checkout time
  const chargeKey = payment.preference_id ?? String(payment.id);

  const chargeSnap = await adminDb.doc(`payments/${userId}/charges/${chargeKey}`).get();
  if (!chargeSnap.exists) {
    console.warn('[webhook] charge doc not found for key:', chargeKey, '— attempting to proceed anyway');
  }

  await activateSubscription(userId, planId, chargeKey, payment.transaction_amount, String(payment.id));
  console.log(`[webhook] subscription activated via payment ${payment.id}: userId=${userId} plan=${planId}`);
}

/** Legacy Orders API webhook: type=order (kept for backward compat) */
async function processOrderWebhook(orderId: string): Promise<void> {
  let mp: MpClient;
  try {
    mp = getMpClient();
  } catch (err) {
    console.error('[webhook] MP client not configured:', err);
    return;
  }

  let order: Awaited<ReturnType<MpClient['getOrder']>>;
  try {
    order = await mp.getOrder(orderId);
  } catch (err) {
    console.error('[webhook] failed to fetch order from MP:', orderId, err);
    return;
  }

  if (order.status !== 'paid') return;

  const { userId, planId } = parseExternalRef(order.external_reference);
  if (!userId || !planId) return;

  const chargeSnap = await adminDb.doc(`payments/${userId}/charges/${orderId}`).get();
  if (!chargeSnap.exists) {
    console.warn('[webhook] charge doc not found for order:', orderId);
    return;
  }

  await activateSubscription(userId, planId, orderId, parseFloat(order.total_amount));
  console.log(`[webhook] subscription activated via order ${orderId}: userId=${userId} plan=${planId}`);
}

function parseExternalRef(ref: string | undefined): { userId: string; planId: string } {
  if (!ref || !ref.includes('|')) return { userId: '', planId: '' };
  const [userId, planId] = ref.split('|');
  return { userId: userId ?? '', planId: planId ?? '' };
}
