import { Router, type Request, type Response, type NextFunction } from 'express';

import { config } from './config';
import { adminAuth } from './firebase';

/**
 * Giphy proxy — keeps the API key server-side and normalizes Giphy's payload down to the
 * few fields the chat GIF picker needs. Token-gated (same Firebase ID token as the socket
 * handshake) so it can't be used anonymously to burn our Giphy quota.
 *
 *   GET /giphy/search?q=cats&limit=24   (cb: GiphyGif[])
 *   GET /giphy/trending?limit=24        (cb: GiphyGif[])
 */
export interface GiphyGif {
  id: string;
  url: string; // full-size gif to send
  previewUrl: string; // small gif for the picker grid
  title: string;
}

const GIPHY_BASE = 'https://api.giphy.com/v1/gifs';
const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 50;

/** Verify the caller's Firebase ID token from `Authorization: Bearer <token>`. */
async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    await adminAuth.verifyIdToken(token);
    next();
  } catch {
    res.status(401).json({ error: 'unauthorized' });
  }
}

/** Clamp the requested limit to a sane range. */
function parseLimit(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(n)));
}

/** Map a Giphy API item down to our wire shape, preferring lightweight renditions. */
function normalize(item: any): GiphyGif {
  const images = item?.images ?? {};
  return {
    id: String(item?.id ?? ''),
    url: images.downsized_medium?.url ?? images.original?.url ?? '',
    previewUrl: images.fixed_height_small?.url ?? images.fixed_width_small?.url ?? images.original?.url ?? '',
    title: String(item?.title ?? '')
  };
}

async function fetchGiphy(path: string, params: Record<string, string>, res: Response): Promise<void> {
  if (!config.giphy.apiKey) {
    res.status(503).json({ error: 'giphy-not-configured' });
    return;
  }
  const qs = new URLSearchParams({ api_key: config.giphy.apiKey, rating: config.giphy.rating, ...params });
  try {
    const upstream = await fetch(`${GIPHY_BASE}/${path}?${qs}`);
    if (!upstream.ok) {
      res.status(502).json({ error: 'giphy-upstream', status: upstream.status });
      return;
    }
    const body = (await upstream.json()) as { data?: unknown[] };
    res.json((body.data ?? []).map(normalize).filter((g) => g.url));
  } catch (err) {
    console.error('[giphy] fetch failed', err);
    res.status(502).json({ error: 'giphy-upstream' });
  }
}

export const giphyRouter = Router();

giphyRouter.use(requireAuth);

giphyRouter.get('/search', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) {
    res.json([]);
    return;
  }
  void fetchGiphy('search', { q, limit: String(parseLimit(req.query.limit)) }, res);
});

giphyRouter.get('/trending', (req, res) => {
  void fetchGiphy('trending', { limit: String(parseLimit(req.query.limit)) }, res);
});
