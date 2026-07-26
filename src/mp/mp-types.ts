/**
 * Mercado Pago Orders API — TypeScript types.
 *
 * Covers the subset of the Orders API used by this project: PIX payments via
 * POST /v1/orders (automatic processing mode). Extend as needed.
 *
 * Docs: https://www.mercadopago.com.br/developers/pt/docs/checkout-api-orders/payment-integration/pix
 */

export interface MpPaymentMethod {
  id: 'pix' | 'credit_card' | 'debit_card';
  type: 'bank_transfer' | 'credit_card' | 'debit_card';
  /** PIX copy-paste (Pix Copia e Cola) string. Present on PIX payments. */
  qr_code?: string;
  /** Base64-encoded PNG of the scannable QR code. Present on PIX payments. */
  qr_code_base64?: string;
  /** URL to MP-hosted payment page (ticket_url for link/button option). */
  ticket_url?: string;
}

export interface MpTransaction {
  id: string;
  reference_id?: string;
  status: MpTransactionStatus;
  status_detail: string;
  amount: string;
  payment_method: MpPaymentMethod;
}

export type MpTransactionStatus =
  | 'action_required'   // waiting for payer action (e.g. awaiting PIX transfer)
  | 'processed'         // payment collected
  | 'pending'
  | 'canceled'
  | 'rejected'
  | 'refunded'
  | 'charged_back';

export type MpOrderStatus =
  | 'open'
  | 'action_required'   // waiting_transfer for PIX
  | 'paid'
  | 'canceled'
  | 'expired';

export interface MpOrder {
  id: string;
  type: string;
  total_amount: string;
  external_reference?: string;
  status: MpOrderStatus;
  status_detail?: string;
  capture_mode?: string;
  processing_mode?: string;
  transactions: {
    payments: MpTransaction[];
  };
}

/** Body sent to POST /v1/orders to create a PIX payment. */
export interface MpCreateOrderBody {
  total_amount: string;
  external_reference: string;
  processing_mode: 'automatic' | 'manual';
  payer: { email: string };
  transactions: {
    payments: Array<{
      amount: string;
      payment_method: { id: 'pix'; type: 'bank_transfer' };
      expiration_time?: string; // ISO 8601 duration, e.g. "PT30M"
    }>;
  };
}

/** Webhook notification body from Mercado Pago. */
export interface MpWebhookNotification {
  action: string;
  api_version: string;
  application_id: string;
  date_created: string;
  id: string;
  live_mode: boolean;
  type: 'order' | 'payment';
  user_id: number;
  data: {
    id: string;
  };
}

// ---------------------------------------------------------------------------
// Checkout Pro — Preferences API
// ---------------------------------------------------------------------------

export interface MpPreferenceItem {
  id: string;
  title: string;
  description?: string;
  quantity: number;
  unit_price: number;
  currency_id?: string;
}

/** Body for POST /checkout/preferences (Checkout Pro). */
export interface MpCreatePreferenceBody {
  items: MpPreferenceItem[];
  payer?: { email: string; name?: string };
  payment_methods?: {
    excluded_payment_types?: Array<{ id: string }>;
    excluded_payment_methods?: Array<{ id: string }>;
    installments?: number;
  };
  back_urls?: {
    success: string;
    failure?: string;
    pending?: string;
  };
  auto_return?: 'approved' | 'all';
  external_reference?: string;
  notification_url?: string;
  statement_descriptor?: string;
  expires?: boolean;
  expiration_date_to?: string;
}

/** Response from POST /checkout/preferences. */
export interface MpPreference {
  id: string;
  /** Live checkout URL — redirect here in production. */
  init_point: string;
  /** Sandbox checkout URL — use this with TEST_ credentials. */
  sandbox_init_point: string;
  external_reference?: string;
  date_created?: string;
}

// ---------------------------------------------------------------------------
// Checkout Pro — Payment (result of a completed preference checkout)
// ---------------------------------------------------------------------------

export type MpPaymentStatus =
  | 'approved'
  | 'pending'
  | 'in_process'
  | 'rejected'
  | 'cancelled'
  | 'refunded'
  | 'charged_back';

/** Response from GET /v1/payments/:id — fetched when a webhook fires type=payment. */
export interface MpPayment {
  id: number;
  status: MpPaymentStatus;
  status_detail: string;
  date_created: string;
  date_approved?: string;
  external_reference?: string;
  transaction_amount: number;
  currency_id: string;
  payment_method_id: string;
  payment_type_id: string;
  preference_id?: string;
}
