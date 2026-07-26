/**
 * Profile Boost router — POST /profile/boost
 *
 * Sets `boostExpiresAt` on the user's profile doc for 24 hours.
 * Requires an active yearly subscription.
 * The recommendations endpoint should order boosted profiles first.
 */

import { Router, Request, Response, NextFunction } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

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

const BOOST_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours

export const profileBoostRouter = Router();

/**
 * POST /profile/boost
 * Activates a 24-hour profile boost for the authenticated user.
 * Requires an active yearly subscription.
 */
profileBoostRouter.post(
  '/boost',
  requireAuth as unknown as (req: Request, res: Response, next: NextFunction) => void,
  async (req: Request, res: Response): Promise<void> => {
    const uid = (req as AuthedRequest).uid;

    // Verify the user has an active yearly subscription
    const subDoc = await adminDb.doc(`subscriptions/${uid}`).get();
    if (!subDoc.exists) {
      res.status(403).json({ error: 'no_subscription' });
      return;
    }

    const sub = subDoc.data()!;
    const isYearlyActive = sub['status'] === 'active' && sub['planType'] === 'yearly';

    if (!isYearlyActive) {
      res.status(403).json({ error: 'yearly_plan_required', message: 'Impulsionar perfil requer o plano Anual.' });
      return;
    }

    const boostExpiresAt = Timestamp.fromMillis(Date.now() + BOOST_DURATION_MS);

    try {
      await adminDb.doc(`profiles/${uid}`).update({
        boostExpiresAt,
        updatedAt: FieldValue.serverTimestamp()
      });

      res.json({
        boosted: true,
        boostExpiresAt: boostExpiresAt.toDate().toISOString()
      });
    } catch (err) {
      console.error('[profile-boost] failed to set boost:', err);
      res.status(500).json({ error: 'internal_error' });
    }
  }
);
