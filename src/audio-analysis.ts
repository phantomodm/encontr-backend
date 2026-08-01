import { Router, Request, Response, NextFunction } from 'express';
import { AssemblyAI } from 'assemblyai';
import { adminAuth, adminDb } from './firebase';
import { config } from './config';

export const audioAnalysisRouter = Router();

// ── Auth middleware ───────────────────────────────────────────────────────────

async function verifyToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing authorization header' });
    return;
  }
  try {
    const decoded = await adminAuth.verifyIdToken(header.slice(7));
    (req as Request & { uid: string }).uid = decoded.uid;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// ── AssemblyAI client (lazy — returns 503 when key absent) ───────────────────

function getClient(): AssemblyAI | null {
  const key = config.assemblyAI.apiKey;
  if (!key) return null;
  return new AssemblyAI({ apiKey: key });
}

// ── POST /audio/transcribe ────────────────────────────────────────────────────

/**
 * Transcribes a user's intro audio via AssemblyAI and writes enriched results
 * (transcription, sentiment, word count) to the user's Firestore profile so the
 * Cloud Run scoring worker can incorporate them without needing its own API key.
 *
 * Body: { audioUrl: string }
 * The audioUrl must be publicly readable (Firebase Storage download URL with token).
 *
 * The endpoint is idempotent — re-calling it with the same audioUrl overwrites the
 * previous result in `profiles/{uid}/audio_transcript/data`.
 */
audioAnalysisRouter.post('/transcribe', verifyToken, async (req: Request, res: Response) => {
  const uid = (req as Request & { uid: string }).uid;
  const { audioUrl } = req.body as { audioUrl?: string };

  if (!audioUrl) {
    res.status(400).json({ error: 'audioUrl is required' });
    return;
  }

  const client = getClient();
  if (!client) {
    res.status(503).json({ error: 'AssemblyAI not configured (ASSEMBLYAI_API_KEY missing)' });
    return;
  }

  try {
    console.log(`[audio-analysis] uid=${uid} starting transcription`);

    const transcript = await client.transcripts.transcribe({
      audio: audioUrl,
      // Explicit model list: try universal-3-5-pro first, fall back to universal-2.
      // Without this the API defaults to ["universal-3-pro", "universal-2"].
      speech_models: ['universal-3-5-pro', 'universal-2'],
      // No language_code → auto-detects Brazilian Portuguese
      sentiment_analysis: true,
      auto_highlights: true
    });

    if (transcript.status === 'error') {
      console.error(`[audio-analysis] uid=${uid} AssemblyAI error: ${transcript.error}`);
      res.status(502).json({ error: `Transcription failed: ${transcript.error}` });
      return;
    }

    // Aggregate sentiment proportions
    const sentimentResults = transcript.sentiment_analysis_results ?? [];
    let positiveCount = 0, neutralCount = 0, negativeCount = 0;
    for (const s of sentimentResults) {
      if (s.sentiment === 'POSITIVE') positiveCount++;
      else if (s.sentiment === 'NEGATIVE') negativeCount++;
      else neutralCount++;
    }
    const total = sentimentResults.length || 1;
    const sentiment = {
      positive: positiveCount / total,
      neutral: neutralCount / total,
      negative: negativeCount / total
    };

    const wordCount = transcript.words?.length ?? 0;
    const audioDurationSeconds = transcript.audio_duration ?? 0;
    const speakingRate = audioDurationSeconds > 0
      ? Math.round((wordCount / audioDurationSeconds) * 60)
      : 0;

    // Filler-word count from auto_highlights
    const highlights = transcript.auto_highlights_result?.results ?? [];
    const fillerWords = new Set(['né', 'tipo', 'assim', 'então', 'hm', 'ah', 'uh', 'um', 'er']);
    const fillerWordCount = highlights
      .filter(h => fillerWords.has(h.text.toLowerCase()))
      .reduce((sum, h) => sum + (h.count ?? 0), 0);

    const result = {
      transcription: transcript.text ?? '',
      sentiment,
      wordCount,
      fillerWordCount,
      speakingRate,
      audioDurationSeconds,
      analyzedAt: new Date().toISOString()
    };

    // Persist to Firestore so the scoring worker can read it without calling AssemblyAI again.
    await adminDb
      .doc(`profiles/${uid}/audio_transcript/data`)
      .set(result, { merge: false });

    console.log(
      `[audio-analysis] uid=${uid} done — words=${wordCount} sentiment.positive=${sentiment.positive.toFixed(2)}`
    );

    res.json({ ok: true, ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[audio-analysis] uid=${uid} failed:`, err);
    res.status(500).json({ error: message });
  }
});

// ── GET /audio/transcribe/:uid (admin — read cached result) ──────────────────

audioAnalysisRouter.get('/transcribe/:uid', verifyToken, async (req: Request, res: Response) => {
  const callerUid = (req as Request & { uid: string }).uid;
  const targetUid = req.params['uid'];

  // Users can only read their own transcript; admins (roles/{uid} doc) can read any.
  if (callerUid !== targetUid) {
    const roleSnap = await adminDb.doc(`roles/${callerUid}`).get();
    if (!roleSnap.exists) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
  }

  const snap = await adminDb.doc(`profiles/${targetUid}/audio_transcript/data`).get();
  if (!snap.exists) {
    res.status(404).json({ error: 'No transcript found' });
    return;
  }
  res.json({ ok: true, ...snap.data() });
});
