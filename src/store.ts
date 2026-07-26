import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { FieldValue, type DocumentSnapshot } from 'firebase-admin/firestore';

import { adminDb } from './firebase';
import {
  ChatMember,
  ChatMessage,
  Conversation,
  ChatContentType,
  GeoPoint,
  Participant,
  Reveal,
  RoomIdentity
} from './types';
import { distanceKm } from './geo';

const CONVERSATIONS = 'conversations';
const MESSAGES = 'messages';
const REVEALS = 'reveals';
const HISTORY_LIMIT = 500;
// setTimeout overflows past ~24.8 days (32-bit ms); longer TTLs are handled by the sweep.
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Firestore-backed conversation/message store for the chat server.
 *
 * Scope per the agreed design: public rooms + ephemeral groups are the server's source of
 * truth (here in Firestore: `conversations/{id}` docs + a `messages` subcollection); 1:1
 * direct DMs are persisted in Firestore directly by the client and are not served from here.
 *
 * Durability:
 *  - Conversations, messages, membership and read state survive restarts.
 *  - Ephemeral groups carry `expiresAt`. Prompt destruction uses an in-process timer, but
 *    correctness across restarts comes from `sweepExpiredGroups()` (run on boot + on an
 *    interval) — a group whose timer was lost to a restart still gets purged.
 *
 * Emits 'destroyed' (conversationId) when a group's TTL fires or an admin tears a room down,
 * so the socket layer can notify the room. All methods are async (Firestore I/O).
 */
export class ConversationStore extends EventEmitter {
  private readonly db = adminDb;
  private readonly ttlTimers = new Map<string, NodeJS.Timeout>();

  private get conversations() {
    return this.db.collection(CONVERSATIONS);
  }

  private messages(conversationId: string) {
    return this.conversations.doc(conversationId).collection(MESSAGES);
  }

  private revealsCol(conversationId: string) {
    return this.conversations.doc(conversationId).collection(REVEALS);
  }

  /** Raw conversation doc data (keeps server-only `participants`/`members`/`memberIds`). */
  private async rawConv(
    conversationId: string
  ): Promise<(Conversation & { memberIds?: string[] }) | null> {
    const doc = await this.conversations.doc(conversationId).get();
    return doc.exists ? ({ ...(doc.data() as Conversation), conversationId: doc.id }) : null;
  }

  private isAliased(conv: { type: Conversation['type'] } | null | undefined): boolean {
    return !!conv && conv.type !== 'direct';
  }

  /** Boot-time reconciliation: purge already-expired groups, then arm timers for live ones. */
  async init(): Promise<void> {
    await this.sweepExpiredGroups();
    const live = await this.conversations.where('type', '==', 'group').get();
    for (const doc of live.docs) {
      const expiresAt = doc.get('expiresAt') as string | undefined;
      if (expiresAt) this.armTtl(doc.id, new Date(expiresAt).getTime());
    }
  }

  /** Conversations a user can see: their memberships + all public rooms. */
  async list(userId: string): Promise<Conversation[]> {
    const [publics, mine] = await Promise.all([
      this.conversations.where('type', '==', 'public').get(),
      this.conversations.where('memberIds', 'array-contains', userId).get()
    ]);
    const byId = new Map<string, Conversation>();
    for (const doc of [...publics.docs, ...mine.docs]) byId.set(doc.id, this.toConversation(doc));
    return [...byId.values()];
  }

  async get(conversationId: string): Promise<Conversation | null> {
    const doc = await this.conversations.doc(conversationId).get();
    return doc.exists ? this.toConversation(doc) : null;
  }

  async history(conversationId: string): Promise<ChatMessage[]> {
    const snap = await this.messages(conversationId)
      .orderBy('createdAt')
      .limit(HISTORY_LIMIT)
      .get();
    return snap.docs.map((d) => d.data() as ChatMessage);
  }

  async createGroup(input: {
    creatorId: string;
    creatorName: string;
    title: string;
    members: ChatMember[];
    ttlMinutes: number;
  }): Promise<Conversation> {
    const id = randomUUID();
    const members: ChatMember[] = [
      { userId: input.creatorId, displayName: input.creatorName, role: 'owner' },
      ...input.members
    ];
    const conv: Conversation = {
      conversationId: id,
      type: 'group',
      title: input.title,
      createdBy: input.creatorId,
      members,
      expiresAt: new Date(Date.now() + input.ttlMinutes * 60_000).toISOString(),
      lastMessage: null
    };
    await this.write(conv);
    this.armTtl(id, new Date(conv.expiresAt as string).getTime());
    return conv;
  }

  async createRoom(input: {
    creatorId: string;
    creatorName: string;
    title: string;
    radiusKm: number;
    center?: GeoPoint;
    centerLabel: string;
  }): Promise<Conversation> {
    const id = randomUUID();
    const conv: Conversation = {
      conversationId: id,
      type: 'public',
      title: input.title,
      createdBy: input.creatorId,
      members: [{ userId: input.creatorId, displayName: input.creatorName, role: 'owner' }],
      radiusKm: input.radiusKm,
      center: input.center,
      centerLabel: input.centerLabel,
      lastMessage: null
    };
    await this.write(conv);
    return conv;
  }

  /** Public rooms whose geofence contains the given point. */
  async nearbyRooms(point: GeoPoint): Promise<Conversation[]> {
    const snap = await this.conversations.where('type', '==', 'public').get();
    return snap.docs
      .map((d) => this.toConversation(d))
      .filter((c) => c.center !== undefined && distanceKm(point, c.center) <= (c.radiusKm ?? 0));
  }

  async addMessage(input: {
    conversationId: string;
    senderId: string; // the sender's REAL uid
    senderName: string;
    content: string;
    contentType: ChatContentType;
    mediaUrl?: string;
  }): Promise<ChatMessage> {
    // Aliased rooms: replace the real identity with the sender's participantId/alias/avatar,
    // and refuse to record a message until they've entered an alias.
    const conv = await this.rawConv(input.conversationId);
    let senderId = input.senderId;
    let senderName = input.senderName;
    let senderAvatar: string | undefined;
    if (this.isAliased(conv)) {
      const p = conv?.participants?.find((x) => x.userId === input.senderId);
      if (!p) throw new Error('no-identity');
      senderId = p.participantId;
      senderName = p.alias;
      senderAvatar = p.avatar;
    }
    const message: ChatMessage = {
      messageId: randomUUID(),
      conversationId: input.conversationId,
      senderId,
      senderName,
      content: input.content,
      contentType: input.contentType,
      mediaUrl: input.mediaUrl,
      senderAvatar,
      readBy: [],
      createdAt: new Date().toISOString()
    };
    await Promise.all([
      this.messages(input.conversationId).doc(message.messageId).set(message),
      this.conversations.doc(input.conversationId).update({ lastMessage: message })
    ]);
    return message;
  }

  /**
   * Mark every message not sent by the reader as read; returns the ones changed. `readerId` is
   * the reader's REAL uid — readBy is keyed by participantId in aliased rooms so it lines up with
   * the (aliased) message `senderId`.
   */
  async markRead(conversationId: string, readerId: string): Promise<ChatMessage[]> {
    const conv = await this.rawConv(conversationId);
    const reader = this.isAliased(conv)
      ? conv?.participants?.find((p) => p.userId === readerId)?.participantId ?? readerId
      : readerId;
    const snap = await this.messages(conversationId).get();
    const changed: ChatMessage[] = [];
    const batch = this.db.batch();
    for (const doc of snap.docs) {
      const m = doc.data() as ChatMessage;
      if (m.senderId !== reader && !m.readBy.includes(reader)) {
        batch.update(doc.ref, { readBy: FieldValue.arrayUnion(reader) });
        changed.push({ ...m, readBy: [...m.readBy, reader] });
      }
    }
    if (changed.length) await batch.commit();
    return changed;
  }

  async canManage(conversationId: string, userId: string): Promise<boolean> {
    const conv = await this.rawConv(conversationId); // raw → real member ids/roles, not aliased
    const role = conv?.members.find((m) => m.userId === userId)?.role;
    return role === 'owner' || role === 'moderator';
  }

  // ── Anonymous identities + one-way reveal ──────────────────────
  /** This user's identity in an aliased conversation (null until they enter an alias). */
  async getIdentity(conversationId: string, userId: string): Promise<RoomIdentity | null> {
    const conv = await this.rawConv(conversationId);
    const p = conv?.participants?.find((x) => x.userId === userId);
    return p ? { participantId: p.participantId, alias: p.alias, avatar: p.avatar } : null;
  }

  /** Resolve an opaque participantId back to its full (server-side) participant record. */
  async participantById(conversationId: string, participantId: string): Promise<Participant | null> {
    const conv = await this.rawConv(conversationId);
    return conv?.participants?.find((p) => p.participantId === participantId) ?? null;
  }

  /** Claim/replace a pseudonym + avatar; mints a participantId on first entry (idempotent id). */
  async setIdentity(conversationId: string, userId: string, alias: string, avatar: string): Promise<RoomIdentity> {
    const conv = await this.rawConv(conversationId);
    if (!conv) throw new Error('no-conversation');
    const role = conv.members.find((m) => m.userId === userId)?.role ?? 'member';
    const participants = conv.participants ?? [];
    const existing = participants.find((p) => p.userId === userId);
    const entry: Participant = {
      participantId: existing?.participantId ?? randomUUID(),
      userId,
      alias,
      avatar,
      role
    };
    const next = existing ? participants.map((p) => (p.userId === userId ? entry : p)) : [...participants, entry];
    await this.conversations.doc(conversationId).update({ participants: next });
    return { participantId: entry.participantId, alias, avatar };
  }

  async setReveal(conversationId: string, fromUserId: string, toUserId: string, fromParticipantId: string): Promise<void> {
    await this.revealsCol(conversationId)
      .doc(`${fromUserId}__${toUserId}`)
      .set({ fromUserId, toUserId, fromParticipantId } satisfies Reveal);
  }

  async clearReveal(conversationId: string, fromUserId: string, toUserId: string): Promise<void> {
    await this.revealsCol(conversationId).doc(`${fromUserId}__${toUserId}`).delete();
  }

  /** Reveals granted TO a user (so a re-join can re-hydrate the profiles they can see). */
  async getRevealsTo(conversationId: string, toUserId: string): Promise<Reveal[]> {
    const snap = await this.revealsCol(conversationId).where('toUserId', '==', toUserId).get();
    return snap.docs.map((d) => d.data() as Reveal);
  }

  async destroy(conversationId: string): Promise<boolean> {
    const ref = this.conversations.doc(conversationId);
    const doc = await ref.get();
    if (!doc.exists) {
      this.clearTimer(conversationId);
      return false;
    }
    // Purge the message + reveal subcollections, then the conversation doc (identities live on
    // the doc itself as `participants`, so they go with it).
    const [msgs, reveals] = await Promise.all([
      this.messages(conversationId).get(),
      this.revealsCol(conversationId).get()
    ]);
    const batch = this.db.batch();
    for (const m of msgs.docs) batch.delete(m.ref);
    for (const r of reveals.docs) batch.delete(r.ref);
    batch.delete(ref);
    await batch.commit();

    this.clearTimer(conversationId);
    this.emit('destroyed', conversationId);
    return true;
  }

  /** Destroy every group whose TTL has elapsed (idempotent; safe to run on a schedule). */
  async sweepExpiredGroups(): Promise<void> {
    // Only groups carry `expiresAt`, so an inequality on it (auto-indexed, no composite
    // index needed) returns exactly the expired groups.
    const snap = await this.conversations.where('expiresAt', '<=', new Date().toISOString()).get();
    for (const doc of snap.docs) await this.destroy(doc.id);
  }

  // ── internals ─────────────────────────────────────────────────
  /** Persist a conversation, denormalizing `memberIds` for the array-contains query. */
  private write(conv: Conversation): Promise<unknown> {
    return this.conversations.doc(conv.conversationId).set({
      ...conv,
      memberIds: conv.members.map((m) => m.userId)
    });
  }

  /**
   * Map a Firestore doc to the peer-facing Conversation. Drops the internal `memberIds`, and for
   * aliased rooms replaces `members` with the pseudonymous `participants` (stripping the real uid)
   * so no real identity is ever sent to peers.
   */
  private toConversation(doc: DocumentSnapshot): Conversation {
    const { memberIds, participants, ...rest } = (doc.data() ?? {}) as Conversation & {
      memberIds?: string[];
    };
    if (rest.type !== 'direct') {
      const aliasedMembers: ChatMember[] = (participants ?? []).map((p) => ({
        userId: p.participantId,
        displayName: p.alias,
        avatar: p.avatar,
        role: p.role
      }));
      return { ...rest, members: aliasedMembers, conversationId: doc.id };
    }
    return { ...rest, conversationId: doc.id };
  }

  private armTtl(id: string, expiryMs: number): void {
    const delay = Math.max(0, expiryMs - Date.now());
    if (delay > MAX_TIMER_MS) return; // too far out for a timer; the sweep will catch it
    this.clearTimer(id);
    this.ttlTimers.set(
      id,
      setTimeout(() => {
        void this.destroy(id);
      }, delay)
    );
  }

  private clearTimer(id: string): void {
    const timer = this.ttlTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.ttlTimers.delete(id);
    }
  }
}
