/**
 * Mercado Pago webhook signature validation.
 *
 * MP sends an `x-signature` header in the format `ts=<timestamp>,v1=<hash>`.
 * The signed manifest is: `id:{data.id};request-date:{ts};`
 * where data.id is the Order/Payment ID from the notification query params or body.
 *
 * Docs: https://www.mercadopago.com.br/developers/pt/docs/checkout-api-orders/notifications
 */

import crypto from 'crypto';

interface SignatureParts {
  ts: string;
  v1: string;
}

function parseSignatureHeader(header: string): SignatureParts | null {
  const parts: Record<string, string> = {};
  for (const segment of header.split(',')) {
    const eqIdx = segment.indexOf('=');
    if (eqIdx === -1) continue;
    parts[segment.slice(0, eqIdx).trim()] = segment.slice(eqIdx + 1).trim();
  }
  if (!parts['ts'] || !parts['v1']) return null;
  return { ts: parts['ts'], v1: parts['v1'] };
}

/**
 * Verify the x-signature header on a Mercado Pago webhook notification.
 *
 * @param xSignature  Value of the `x-signature` header.
 * @param dataId      The resource ID — for Orders API: the Order ID from `?data.id=` query param.
 * @param secret      The webhook secret registered in the MP developer dashboard.
 * @returns `true` if the signature is valid, `false` otherwise.
 */
export function verifyMpWebhook(xSignature: string, dataId: string, secret: string): boolean {
  if (!secret) return false;

  const parts = parseSignatureHeader(xSignature);
  if (!parts) return false;

  const manifest = `id:${dataId};request-date:${parts.ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');

  try {
    return crypto.timingSafeEqual(
      Buffer.from(parts.v1, 'hex'),
      Buffer.from(expected, 'hex')
    );
  } catch {
    return false;
  }
}
