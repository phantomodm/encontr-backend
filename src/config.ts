import 'dotenv/config';

export const config = {
  port: Number(process.env.PORT ?? 3001),
  clientOrigin: process.env.CLIENT_ORIGIN ?? 'http://localhost:4200',
  // Firebase Admin credentials used to verify ID tokens on the socket handshake.
  // Provide these explicitly, or leave them empty to fall back to Application
  // Default Credentials (e.g. GOOGLE_APPLICATION_CREDENTIALS / GCP runtime).
  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID ?? '',
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL ?? '',
    // Env vars store the PEM with literal "\n"; turn them back into real newlines.
    privateKey: (process.env.FIREBASE_PRIVATE_KEY ?? '').replace(/\\n/g, '\n')
  },
  // Giphy proxy: the API key stays server-side so it never ships to the browser.
  giphy: {
    apiKey: process.env.GIPHY_API_KEY ?? '',
    rating: process.env.GIPHY_RATING ?? 'pg-13'
  },
  // Mercado Pago — PIX payment collection.
  // MP_ACCESS_TOKEN: use TEST_USR-... prefix for sandbox, APP_USR-... for production.
  // MP_WEBHOOK_SECRET: register a webhook in the MP developer dashboard; paste the
  //   generated secret here. Leave empty in dev to skip signature validation.
  mercadoPago: {
    accessToken: process.env.MP_ACCESS_TOKEN ?? '',
    publicKey: process.env.MP_PUBLIC_KEY ?? '',
    webhookSecret: process.env.MP_WEBHOOK_SECRET ?? '',
    /** Public URL that MP will POST webhook notifications to. Leave empty in local dev (no inbound traffic). */
    notificationUrl: process.env.MP_NOTIFICATION_URL ?? '',
    /** Base URL of the frontend — used to build back_urls. */
    frontendUrl: process.env.FRONTEND_URL ?? 'http://localhost:4200'
  },
  // AssemblyAI — server-side speech transcription. Key never sent to the client.
  assemblyAI: {
    apiKey: process.env.ASSEMBLYAI_API_KEY ?? ''
  },
  // Cloud Run scoring worker + Cloud Tasks queue.
  scoringWorker: {
    url: process.env.SCORING_WORKER_URL ?? 'http://localhost:8080',
    gcpProject: process.env.GCP_PROJECT ?? '',
    queue: process.env.SCORING_QUEUE ?? 'profile-scoring',
    queueLocation: process.env.QUEUE_LOCATION ?? 'southamerica-east1',
    serviceAccount: process.env.WORKER_SERVICE_ACCOUNT ?? ''
  }
};
