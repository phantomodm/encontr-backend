import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

import { config } from './config';

/**
 * Firebase Admin singleton — used to verify client ID tokens on the socket
 * handshake. Prefers explicit service-account credentials from config; falls
 * back to Application Default Credentials when those aren't supplied.
 */
function initAdmin() {
  if (getApps().length) return;

  const { projectId, clientEmail, privateKey } = config.firebase;
  if (projectId && clientEmail && privateKey) {
    initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) });
  } else {
    initializeApp({ credential: applicationDefault() });
  }
}

initAdmin();

export const adminAuth = getAuth();
export const adminDb = getFirestore();
// Conversations carry optional fields (center, matchId, expiresAt…) that are often
// undefined; let Firestore drop them instead of throwing on write.
adminDb.settings({ ignoreUndefinedProperties: true });

/**
 * Per-profile gate: true when this user's Firestore profile explicitly disables
 * public-room creation (`profiles/{uid}.roomCreationDisabled === true`).
 *
 * Fails OPEN — a missing profile or an unreadable Firestore (e.g. credentials not
 * yet wired in the scaffold) is treated as "allowed" so room creation keeps working;
 * only an explicit `true` blocks. The flag is an admin moderation control, not a
 * security boundary.
 */
export async function isRoomCreationDisabled(uid: string): Promise<boolean> {
  try {
    const snap = await adminDb.doc(`profiles/${uid}`).get();
    return snap.get('roomCreationDisabled') === true;
  } catch (err) {
    console.warn(`[gate] could not read profile ${uid}; allowing room creation`, err);
    return false;
  }
}
