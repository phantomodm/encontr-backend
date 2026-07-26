import { Server, Socket } from 'socket.io';

import { adminAuth, isRoomCreationDisabled } from './firebase';
import { ConversationStore } from './store';
import { ChatMember, GeoPoint, RoomIdentity, SendMessageInput } from './types';

/**
 * Socket.IO event contract (a Socket.IO "room" == a conversationId):
 *
 *   → conversation:list            (cb: Conversation[])
 *   → room:nearby     {lat,lng}    (cb: Conversation[])
 *   → conversation:join  id        (cb: { conversation, messages })
 *   → conversation:leave id
 *   → message:send   {conversationId, content, contentType, mediaUrl}  (cb: ChatMessage)
 *        ⇒ message:new        (ChatMessage)            broadcast to room
 *   → typing         {conversationId, isTyping}
 *        ⇒ typing:update      {conversationId, userId, displayName, isTyping}
 *   → read           {conversationId}
 *        ⇒ read:update        {conversationId, readerId}
 *   → group:create   {title, members, ttlMinutes}      (cb: Conversation)
 *   → room:create    {title, radiusKm, center, centerLabel} (cb: Conversation | {error})
 *        error 'room-creation-disabled' when the creator's profile is gated
 *   → conversation:destroy id      (cb: {ok} | {ok:false,error})
 *        ⇒ conversation:destroyed  {conversationId}    broadcast to room
 *
 * Anonymous identities + one-way reveal (aliased rooms/groups only):
 *   → conversation:join returns { conversation, messages, self, reveals } — `self` is null
 *        until the user enters an alias; `reveals` are profiles already revealed to them.
 *   → identity:set   {conversationId, alias, avatar}   (cb: RoomIdentity)
 *   → reveal         {conversationId, toParticipantId} (cb: {ok}|{ok:false})
 *        ⇒ reveal:update   {conversationId, fromParticipantId, userId}  — to the TARGET only
 *   → reveal:revoke  {conversationId, toParticipantId} (cb: {ok}|{ok:false})
 *        ⇒ reveal:revoked  {conversationId, fromParticipantId}          — to the TARGET only
 */
export function registerSocketHandlers(io: Server, store: ConversationStore): void {
  // TTL expiry / admin destroy → tell everyone in the room.
  store.on('destroyed', (conversationId: string) => {
    io.to(conversationId).emit('conversation:destroyed', { conversationId });
  });

  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('unauthorized'));
    try {
      // Verify the Firebase ID token — identity is taken from the verified claims,
      // never from client-supplied userId/displayName.
      const decoded = await adminAuth.verifyIdToken(String(token));
      socket.data.userId = decoded.uid;
      socket.data.displayName = decoded.name ?? decoded.email ?? 'User';
      next();
    } catch {
      next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket: Socket) => {
    const userId = socket.data.userId as string;
    const displayName = socket.data.displayName as string;
    // Cache my room identity per conversation so per-keystroke typing/read events don't re-read it.
    const identities = new Map<string, RoomIdentity>();
    const aliasOf = (conversationId: string) => identities.get(conversationId);

    socket.on('conversation:list', async (_payload, cb?: (c: unknown) => void) =>
      cb?.(await store.list(userId))
    );

    socket.on('room:nearby', async (point: GeoPoint, cb?: (c: unknown) => void) =>
      cb?.(await store.nearbyRooms(point))
    );

    socket.on('conversation:join', async (conversationId: string, cb?: (c: unknown) => void) => {
      socket.join(conversationId);
      const [conversation, messages] = await Promise.all([
        store.get(conversationId),
        store.history(conversationId)
      ]);
      // Resolve my identity (direct → real; aliased → my pseudonym, null until I enter one) and
      // the reveals others have granted me, so the client can render them immediately.
      let self: RoomIdentity | null = null;
      if (conversation && conversation.type !== 'direct') {
        self = await store.getIdentity(conversationId, userId);
        if (self) identities.set(conversationId, self);
      } else if (conversation) {
        self = { participantId: userId, alias: displayName, avatar: '' };
      }
      const grants = await store.getRevealsTo(conversationId, userId);
      const reveals = grants.map((g) => ({ participantId: g.fromParticipantId, userId: g.fromUserId }));
      cb?.({ conversation, messages, self, reveals });
    });

    socket.on(
      'identity:set',
      async (
        { conversationId, alias, avatar }: { conversationId: string; alias: string; avatar: string },
        cb?: (c: unknown) => void
      ) => {
        const self = await store.setIdentity(conversationId, userId, alias, avatar);
        identities.set(conversationId, self);
        cb?.(self);
      }
    );

    socket.on(
      'reveal',
      async (
        { conversationId, toParticipantId }: { conversationId: string; toParticipantId: string },
        cb?: (r: unknown) => void
      ) => {
        const me = aliasOf(conversationId) ?? (await store.getIdentity(conversationId, userId));
        const target = await store.participantById(conversationId, toParticipantId);
        if (!me || !target) return cb?.({ ok: false, error: 'not-found' });
        await store.setReveal(conversationId, userId, target.userId, me.participantId);
        // Deliver the real identity ONLY to the target's sockets in this room.
        const sockets = await io.in(conversationId).fetchSockets();
        for (const s of sockets) {
          if (s.data.userId === target.userId) {
            s.emit('reveal:update', { conversationId, fromParticipantId: me.participantId, userId });
          }
        }
        cb?.({ ok: true });
      }
    );

    socket.on(
      'reveal:revoke',
      async (
        { conversationId, toParticipantId }: { conversationId: string; toParticipantId: string },
        cb?: (r: unknown) => void
      ) => {
        const me = aliasOf(conversationId) ?? (await store.getIdentity(conversationId, userId));
        const target = await store.participantById(conversationId, toParticipantId);
        if (!me || !target) return cb?.({ ok: false, error: 'not-found' });
        await store.clearReveal(conversationId, userId, target.userId);
        const sockets = await io.in(conversationId).fetchSockets();
        for (const s of sockets) {
          if (s.data.userId === target.userId) {
            s.emit('reveal:revoked', { conversationId, fromParticipantId: me.participantId });
          }
        }
        cb?.({ ok: true });
      }
    );

    socket.on('conversation:leave', (conversationId: string) => socket.leave(conversationId));

    socket.on('message:send', async (payload: SendMessageInput, cb?: (m: unknown) => void) => {
      try {
        // addMessage stamps the sender's alias for aliased rooms (throws if they've no identity).
        const message = await store.addMessage({ ...payload, senderId: userId, senderName: displayName });
        io.to(payload.conversationId).emit('message:new', message);
        cb?.(message);
      } catch {
        cb?.({ error: 'no-identity' });
      }
    });

    socket.on('typing', ({ conversationId, isTyping }: { conversationId: string; isTyping: boolean }) => {
      // Broadcast the typist's participantId + alias, never their real identity.
      const me = aliasOf(conversationId);
      socket.to(conversationId).emit('typing:update', {
        conversationId,
        userId: me?.participantId ?? userId,
        displayName: me?.alias ?? displayName,
        isTyping
      });
    });

    socket.on('read', async ({ conversationId }: { conversationId: string }) => {
      const changed = await store.markRead(conversationId, userId);
      if (changed.length) {
        const me = aliasOf(conversationId);
        io.to(conversationId).emit('read:update', { conversationId, readerId: me?.participantId ?? userId });
      }
    });

    socket.on(
      'group:create',
      async (
        payload: { title: string; members: ChatMember[]; ttlMinutes: number },
        cb?: (c: unknown) => void
      ) => {
        const conv = await store.createGroup({ ...payload, creatorId: userId, creatorName: displayName });
        socket.join(conv.conversationId);
        cb?.(conv);
      }
    );

    socket.on(
      'room:create',
      async (
        payload: { title: string; radiusKm: number; center?: GeoPoint; centerLabel: string },
        cb?: (c: unknown) => void
      ) => {
        // Per-profile gate: an admin can disable public-room creation for a user.
        if (await isRoomCreationDisabled(userId)) {
          return cb?.({ error: 'room-creation-disabled' });
        }
        const conv = await store.createRoom({ ...payload, creatorId: userId, creatorName: displayName });
        socket.join(conv.conversationId);
        cb?.(conv);
      }
    );

    socket.on('conversation:destroy', async (conversationId: string, cb?: (r: unknown) => void) => {
      if (!(await store.canManage(conversationId, userId))) return cb?.({ ok: false, error: 'forbidden' });
      await store.destroy(conversationId);
      cb?.({ ok: true });
    });
  });
}
