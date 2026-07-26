// Wire contract — mirrors the Angular ChatService types (dates serialized as ISO strings).

export type ConversationType = 'direct' | 'group' | 'public';
export type ChatRole = 'owner' | 'moderator' | 'member';
export type ChatContentType = 'text' | 'emoji' | 'gif' | 'photo';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface ChatMember {
  // Aliased rooms (group/public) carry participantId + pseudonym here; direct DMs the real values.
  userId: string;
  displayName: string;
  photoUrl?: string;
  avatar?: string; // preset avatar key for aliased members
  role: ChatRole;
}

export interface ChatMessage {
  messageId: string;
  conversationId: string;
  senderId: string; // participantId in aliased rooms, real uid in direct
  senderName: string;
  content: string;
  contentType: ChatContentType;
  mediaUrl?: string;
  senderAvatar?: string; // aliased rooms — preset avatar key of the sender
  readBy: string[]; // participantIds (aliased) / real uids (direct)
  createdAt: string;
}

/** A user's anonymous identity within one aliased conversation (the part peers may see). */
export interface RoomIdentity {
  participantId: string; // opaque, room-scoped — replaces the real uid to peers
  alias: string;
  avatar: string;
}

/** Stored on the conversation doc; `userId` is server-only and stripped before peers see it. */
export interface Participant extends RoomIdentity {
  userId: string;
  role: ChatRole;
}

/** A one-way profile reveal grant from `fromUserId` to `toUserId` within a conversation. */
export interface Reveal {
  fromUserId: string;
  toUserId: string;
  fromParticipantId: string;
}

export interface Conversation {
  conversationId: string;
  type: ConversationType;
  title: string;
  members: ChatMember[];
  participants?: Participant[]; // aliased rooms — per-user pseudonyms (server-side source of truth)
  createdBy?: string;
  matchId?: string;
  expiresAt?: string | null; // group only — ephemeral TTL
  radiusKm?: number; // public only
  center?: GeoPoint; // public only — geofence center
  centerLabel?: string;
  lastMessage?: ChatMessage | null;
}

export interface SendMessageInput {
  conversationId: string;
  content: string;
  contentType: ChatContentType;
  mediaUrl?: string;
}
