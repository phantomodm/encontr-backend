/**
 * Support router — POST /support/ticket
 *
 * Creates a support ticket in Firestore under `supportTickets/{docId}`.
 * Returns a short ticket number (`TK-XXXXXX`) the user can reference.
 * Requires a valid Firebase auth token; ticket is stamped with the user's
 * plan tier so support staff can see priority at a glance.
 */

import { Router, Request, Response, NextFunction } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from './firebase';

interface AuthedRequest extends Request {
  uid: string;
}

async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    (req as AuthedRequest).uid = decoded.uid;
    next();
  } catch {
    res.status(401).json({ error: 'unauthorized' });
  }
}

export const supportRouter = Router();

/**
 * POST /support/ticket
 * Body: { category: string, subject: string, message: string }
 */
supportRouter.post(
  '/ticket',
  requireAuth as unknown as (req: Request, res: Response, next: NextFunction) => void,
  async (req: Request, res: Response): Promise<void> => {
    const uid = (req as AuthedRequest).uid;
    const { category, subject, message } = req.body as {
      category?: string;
      subject?: string;
      message?: string;
    };

    if (!subject?.trim() || !message?.trim()) {
      res.status(400).json({ error: 'subject and message are required' });
      return;
    }

    // Fetch the user's current plan for context
    let planType: string = 'none';
    try {
      const subDoc = await adminDb.doc(`subscriptions/${uid}`).get();
      if (subDoc.exists) {
        const sub = subDoc.data()!;
        if (sub['status'] === 'active') planType = sub['planType'] as string;
      }
    } catch {
      // Non-fatal — proceed without plan info
    }

    try {
      const ref = await adminDb.collection('supportTickets').add({
        userId: uid,
        category: (category ?? 'Outro').trim(),
        subject: subject.trim(),
        message: message.trim(),
        planType,
        status: 'open',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });

      // Ticket number: "TK-" + first 6 chars of the Firestore doc ID (uppercase)
      const ticketNumber = `TK-${ref.id.slice(0, 6).toUpperCase()}`;

      // Write the ticketNumber back onto the doc so it's queryable
      await ref.update({ ticketNumber });

      res.status(201).json({ ticketNumber, ticketId: ref.id });
    } catch (err) {
      console.error('[support] failed to create ticket:', err);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);
