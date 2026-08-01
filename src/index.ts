import http from 'node:http';
import express from 'express';

// Prevent uncaught Firestore/gRPC errors (e.g. missing database) from
// crashing the whole process. Individual routes handle their own errors.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason instanceof Error ? reason.message : reason);
});
import cors from 'cors';
import { Server } from 'socket.io';

import { config } from './config';
import { ConversationStore } from './store';
import { registerSocketHandlers } from './socket';
import { giphyRouter } from './giphy';
import { slidesRouter } from './slides';
import { subscriptionRouter, subscriptionWebhookHandler } from './subscriptions';
import { profileBoostRouter } from './profile-boost';
import { supportRouter } from './support';
import { audioAnalysisRouter } from './audio-analysis';

const app = express();
app.use(cors({ origin: config.clientOrigin }));

// Webhook must be mounted BEFORE express.json() so it receives the raw body
// bytes needed for HMAC-SHA256 signature verification.
app.post('/subscriptions/webhook', express.raw({ type: 'application/json' }), subscriptionWebhookHandler);

app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'encontr.ai-chat', ts: new Date().toISOString() });
});

app.use('/giphy', giphyRouter);
app.use('/slides', slidesRouter);
app.use('/subscriptions', subscriptionRouter);
app.use('/profile', profileBoostRouter);
app.use('/support', supportRouter);
app.use('/audio', audioAnalysisRouter);

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: config.clientOrigin, methods: ['GET', 'POST'] }
});

const store = new ConversationStore();
registerSocketHandlers(io, store);

// Sweep ephemeral groups whose TTL elapsed while the server was down, then keep sweeping
// on an interval as a durable backstop to the per-group in-process timers.
const SWEEP_INTERVAL_MS = 60_000;

// Start HTTP server immediately — subscription/giphy/slides endpoints don't
// need the ConversationStore. Chat features degrade gracefully if Firestore
// is unavailable (e.g. emulator not running in dev).
server.listen(config.port, () => {
  console.log(`backend listening on :${config.port} (cors: ${config.clientOrigin})`);
});

store
  .init()
  .then(() => {
    setInterval(() => {
      store.sweepExpiredGroups().catch((err) => console.error('[sweep] failed', err));
    }, SWEEP_INTERVAL_MS);
    console.log('[store] conversation store ready');
  })
  .catch((err) => {
    console.error('[store] conversation store unavailable (chat degraded):', err.message ?? err);
  });
