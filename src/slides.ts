import { Router, Request, Response, NextFunction } from 'express';
import { adminAuth, adminDb } from './firebase';

export const slidesRouter = Router();

const COLLECTION = 'onboarding_slides';

// ── Auth middleware ──────────────────────────────────────────────────────────

async function verifyToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing authorization header' });
    return;
  }
  try {
    const decoded = await adminAuth.verifyIdToken(header.slice(7));
    (req as any).uid = decoded.uid;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const uid = (req as any).uid as string;
  const roleSnap = await adminDb.doc(`roles/${uid}`).get();
  if (!roleSnap.exists) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  next();
}

const adminMiddleware = [verifyToken, requireAdmin];

// ── Public ───────────────────────────────────────────────────────────────────

/** GET /slides/active — returns active slides ordered by `order` */
slidesRouter.get('/active', async (_req, res) => {
  try {
    const snap = await adminDb
      .collection(COLLECTION)
      .where('active', '==', true)
      .orderBy('order')
      .get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (err) {
    res.status(500).json({ error: 'Failed to load slides' });
  }
});

// ── Admin ────────────────────────────────────────────────────────────────────

/** GET /slides/admin — all slides (admin) */
slidesRouter.get('/admin', ...adminMiddleware, async (_req, res) => {
  try {
    const snap = await adminDb.collection(COLLECTION).orderBy('order').get();
    res.json(snap.docs.map(d => ({ id: d.id, ...d.data() })));
  } catch (err) {
    res.status(500).json({ error: 'Failed to load slides' });
  }
});

/** POST /slides/admin — create slide */
slidesRouter.post('/admin', ...adminMiddleware, async (req, res) => {
  try {
    const now = new Date();
    const ref = await adminDb.collection(COLLECTION).add({
      ...req.body,
      createdAt: now,
      updatedAt: now
    });
    res.status(201).json({ id: ref.id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create slide' });
  }
});

/** PATCH /slides/admin/reorder — batch update order field */
slidesRouter.patch('/admin/reorder', ...adminMiddleware, async (req, res) => {
  try {
    const { orderedIds } = req.body as { orderedIds: string[] };
    if (!Array.isArray(orderedIds)) {
      res.status(400).json({ error: 'orderedIds must be an array' });
      return;
    }
    const batch = adminDb.batch();
    orderedIds.forEach((id, index) => {
      batch.update(adminDb.doc(`${COLLECTION}/${id}`), { order: index, updatedAt: new Date() });
    });
    await batch.commit();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to reorder slides' });
  }
});

/** PATCH /slides/admin/:id — update slide */
slidesRouter.patch('/admin/:id', ...adminMiddleware, async (req, res) => {
  try {
    await adminDb.doc(`${COLLECTION}/${req.params.id}`).update({
      ...req.body,
      updatedAt: new Date()
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update slide' });
  }
});

/** DELETE /slides/admin/:id — delete slide */
slidesRouter.delete('/admin/:id', ...adminMiddleware, async (req, res) => {
  try {
    await adminDb.doc(`${COLLECTION}/${req.params.id}`).delete();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete slide' });
  }
});

/** POST /slides/admin/seed — seed default slides (idempotent) */
slidesRouter.post('/admin/seed', ...adminMiddleware, async (_req, res) => {
  try {
    const existing = await adminDb.collection(COLLECTION).count().get();
    if (existing.data().count > 0) {
      res.json({ ok: true, seeded: false, message: 'Slides already exist' });
      return;
    }
    const now = new Date();
    const defaults = buildDefaultSlides(now);
    const batch = adminDb.batch();
    defaults.forEach(slide => {
      const ref = adminDb.collection(COLLECTION).doc();
      batch.set(ref, slide);
    });
    await batch.commit();
    res.json({ ok: true, seeded: true, count: defaults.length });
  } catch (err) {
    res.status(500).json({ error: 'Failed to seed slides' });
  }
});

function buildDefaultSlides(now: Date): object[] {
  return [
    {
      order: 0, type: 'welcome', active: true,
      title: 'Bem-vindo ao Encontrar',
      subtitle: 'Vamos criar seu perfil em poucos passos.',
      createdAt: now, updatedAt: now
    },
    {
      order: 1, type: 'form', active: true, title: 'Sobre você',
      fields: [
        { key: 'displayName', label: 'Seu nome', type: 'text', required: true },
        { key: 'age', label: 'Idade', type: 'number', required: true, validators: { min: 18, max: 80 } },
        { key: 'gender', label: 'Sou', type: 'select', required: true, options: [{ label: 'Homem', value: 'M' }, { label: 'Mulher', value: 'F' }] },
        { key: 'seekingGender', label: 'Busco', type: 'select', required: true, options: [{ label: 'Homens', value: 'M' }, { label: 'Mulheres', value: 'F' }] },
        { key: 'relationshipStatus', label: 'Estado civil', type: 'select', required: true, options: [{ label: 'Solteiro(a)', value: 'Single' }, { label: 'Separado(a)', value: 'Separated' }, { label: 'Divorciado(a)', value: 'Divorced' }, { label: 'Viúvo(a)', value: 'Widowed' }] },
        { key: 'relationshipSought', label: 'Busco um relacionamento', type: 'select', required: true, options: [{ label: 'Acompanhia', value: 'Acompanhia' }, { label: 'Casual', value: 'Casual' }, { label: 'Casamento', value: 'Marriage' }] },
        { key: 'children', label: 'Filhos', type: 'select', required: true, options: [{ label: 'Tenho filhos', value: 'Has Children' }, { label: 'Não tenho filhos', value: 'No Children' }, { label: 'Quero ter filhos', value: 'Wants Children' }] }
      ],
      createdAt: now, updatedAt: now
    },
    {
      order: 2, type: 'form', active: true, title: 'Descrição física',
      fields: [
        { key: 'height', label: 'Altura (cm)', type: 'number', required: true, validators: { min: 100, max: 250 } },
        { key: 'bodyType', label: 'Tipo de corpo', type: 'select', required: true, options: [{ label: 'Athletic', value: 'Athletic' }, { label: 'Fit', value: 'Fit' }, { label: 'Average', value: 'Average' }, { label: 'Curvy', value: 'Curvy' }, { label: 'Magra', value: 'Magra' }, { label: 'Obese', value: 'Obese' }] }
      ],
      createdAt: now, updatedAt: now
    },
    {
      order: 3, type: 'photo', active: true, title: 'Suas fotos',
      subtitle: 'Use a câmera para tirar suas fotos.',
      photoSlots: [
        { index: 0, label: 'Foto facial sem maquiagem', required: true, warning: 'Esta foto pode ser rejeitada se maquiagem for usada.', conditions: [{ field: 'gender', operator: 'eq', value: 'F' }] },
        { index: 0, label: 'Sua melhor foto', required: true, conditions: [{ field: 'gender', operator: 'eq', value: 'M' }] },
        { index: 1, label: 'Foto de corpo inteiro com roupa', required: true, conditions: [{ field: 'gender', operator: 'eq', value: 'F' }] },
        { index: 1, label: 'Foto completa', required: true, conditions: [{ field: 'gender', operator: 'eq', value: 'M' }] },
        { index: 2, label: 'Sua escolha (opcional)', required: false },
        { index: 3, label: 'Sua escolha (opcional)', required: false }
      ],
      createdAt: now, updatedAt: now
    },
    {
      order: 4, type: 'media', active: true,
      title: 'Se apresente', subtitle: 'Grave um vídeo ou áudio curto.',
      mediaPrompt: 'Nos conte sobre você. O que você busca? Como é essa pessoa? Como você quer se sentir?',
      createdAt: now, updatedAt: now
    }
  ];
}
