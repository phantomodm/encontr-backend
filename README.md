# Encontr.ai — Chat Server

Express + Socket.IO realtime server for **public rooms** and **ephemeral group chats**
(1:1 direct DMs are persisted in Firestore by the client; this server is the source of
truth for rooms/groups only).

## Run

```bash
npm install
cp .env.example .env      # optional — defaults to PORT=3000, CLIENT_ORIGIN=http://localhost:4200
npm run dev               # tsx watch (hot reload) — listens on :3001 by default
# or
npm run build && npm start
```

Health check: `GET http://localhost:3001/health`.

## HTTP endpoints

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `GET` | `/health` | — | liveness |
| `GET` | `/giphy/search?q=&limit=` | `Authorization: Bearer <Firebase ID token>` | proxies Giphy search; ack: `GiphyGif[]` (blank `q` → trending) |
| `GET` | `/giphy/trending?limit=` | `Authorization: Bearer <Firebase ID token>` | ack: `GiphyGif[]` |

`GiphyGif = { id, url, previewUrl, title }`. The Giphy API key (`GIPHY_API_KEY`) stays
server-side; with no key the endpoints return `503 giphy-not-configured`.

## Socket.IO contract

Handshake auth: `{ token }` — a Firebase ID token, verified via `verifyIdToken`; the
socket's identity (`userId`/`displayName`) comes from the token claims, never the client.
A Socket.IO room == a `conversationId`.

| Client emits | Payload | Ack / broadcast |
| --- | --- | --- |
| `conversation:list` | — | ack: `Conversation[]` |
| `room:nearby` | `{ lat, lng }` | ack: `Conversation[]` (geofence match) |
| `conversation:join` | `conversationId` | ack: `{ conversation, messages }` |
| `conversation:leave` | `conversationId` | — |
| `message:send` | `{ conversationId, content, contentType, mediaUrl? }` | ack: `ChatMessage`; broadcast `message:new` |
| `typing` | `{ conversationId, isTyping }` | broadcast `typing:update` |
| `read` | `{ conversationId }` | broadcast `read:update` |
| `group:create` | `{ title, members, ttlMinutes }` | ack: `Conversation` (TTL auto-destroy) |
| `room:create` | `{ title, radiusKm, center?, centerLabel }` | ack: `Conversation` or `{ error: 'room-creation-disabled' }` |
| `conversation:destroy` | `conversationId` | ack: `{ ok }`; broadcast `conversation:destroyed` |

## Done

- **Auth**: Firebase ID token verified in the `io.use` handshake middleware; identity from claims.
- **Room-creation gate**: `room:create` rejects (`{ error: 'room-creation-disabled' }`) when the creator's profile has `roomCreationDisabled`.
- **Persistence**: rooms/groups + messages live in Firestore (`conversations/{id}` + `messages` subcollection) via firebase-admin; survive restarts.
- **Group TTL**: prompt purge via an in-process timer, with a durable `sweepExpiredGroups()` backstop run on boot and every 60s — survives restarts.
- **Giphy proxy**: token-gated `/giphy/search` + `/giphy/trending` keep the API key server-side; wired to the chat GIF picker (`GiphyService`).

## Pending (marked `TODO` in source)

- **Geolocation**: `room:nearby` uses haversine against a supplied point; wire real device location.
- **Scale**: `markRead` reads the conversation's messages and batches updates; fine single-node, revisit (Redis/sharding, geohash queries) for horizontal scale.
