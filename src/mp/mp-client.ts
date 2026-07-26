/**
 * Mercado Pago Orders API — REST client.
 *
 * Uses the Orders API (v1/orders) which is the current recommended integration
 * for Checkout Transparente. The `mercadopago` npm package targets the legacy
 * Payments API, so we call the REST endpoints directly via fetch.
 *
 * Docs: https://www.mercadopago.com.br/developers/pt/docs/checkout-api-orders/overview
 */

import { randomUUID } from 'crypto';
import type { MpCreateOrderBody, MpOrder, MpCreatePreferenceBody, MpPreference, MpPayment } from './mp-types';

const MP_API_BASE = 'https://api.mercadopago.com';

export class MpClient {
  constructor(private readonly accessToken: string) {}

  // ---------------------------------------------------------------------------
  // Orders API (Checkout Transparente / inline PIX)
  // ---------------------------------------------------------------------------

  async createOrder(body: MpCreateOrderBody): Promise<MpOrder> {
    return this.request<MpOrder>('POST', '/v1/orders', body);
  }

  async getOrder(orderId: string): Promise<MpOrder> {
    return this.request<MpOrder>('GET', `/v1/orders/${orderId}`);
  }

  // ---------------------------------------------------------------------------
  // Preferences API (Checkout Pro — hosted checkout page)
  // ---------------------------------------------------------------------------

  /**
   * Create a Checkout Pro preference.
   * Returns `init_point` (live) / `sandbox_init_point` (test) to redirect to.
   */
  async createPreference(body: MpCreatePreferenceBody): Promise<MpPreference> {
    return this.request<MpPreference>('POST', '/checkout/preferences', body);
  }

  /**
   * Fetch a Checkout Pro payment by its numeric ID.
   * Call this from the webhook handler when type=payment fires.
   */
  async getPayment(paymentId: string | number): Promise<MpPayment> {
    return this.request<MpPayment>('GET', `/v1/payments/${paymentId}`);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.accessToken}`,
      'Content-Type': 'application/json',
      'X-Idempotency-Key': randomUUID()
    };

    const res = await fetch(`${MP_API_BASE}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    const json = await res.json();

    if (!res.ok) {
      const detail = (json as { message?: string; cause?: string }).message
        ?? (json as { cause?: string }).cause
        ?? res.statusText;
      throw new Error(`Mercado Pago API ${method} ${path} → ${res.status}: ${detail}`);
    }

    return json as T;
  }
}
