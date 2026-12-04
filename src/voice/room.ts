import { createHmac, randomBytes } from 'node:crypto';
import { AccessToken, RoomServiceClient, ServerError } from 'livekit-server-sdk';

/**
 * One LiveKit room per call, on Chert's LiveKit project. The connector's agent joins it with its own token, and Chert's
 * line bridge joins it with the token the connector puts in its accept. Nothing of a call outlives the call's resource
 * expiry, and no token lives longer than two hours.
 */

/** What a participant needs to join a call's room. */
export interface RoomGrant {
  identity: string;
  token: string;
  /** When the token stops admitting, in Unix milliseconds (whole seconds, as the token says). */
  expiresAt: number;
}

export interface CallRooms {
  /** The `wss://` address of the LiveKit project the rooms live on. */
  readonly livekitUrl: string;
  /** Creates the call's room and returns its name. */
  createRoom(callId: string, resourceExpiresAt: number, serverNow?: () => number): Promise<string>;
  /** A token for the connector's agent: join, publish and subscribe in that room only. */
  agentGrant(room: string, resourceExpiresAt: number): Promise<RoomGrant>;
  /** A token for the line's bridge (`chert-bridge-<call_id>`): join, publish and subscribe, no data. */
  bridgeGrant(room: string, callId: string, resourceExpiresAt: number): Promise<RoomGrant>;
  /** Removes the room. A room that is already gone counts as removed. */
  deleteRoom(room: string): Promise<void>;
}

export const MAX_TOKEN_MS = 2 * 60 * 60 * 1000;
export const BRIDGE_PREFIX = 'chert-bridge-';
export const AGENT_PREFIX = 'nomi-agent-';

export const roomNameFor = (callId: string) => `nomi-${callId.toLowerCase()}`;
export const bridgeIdentityFor = (callId: string) => `${BRIDGE_PREFIX}${callId}`.slice(0, 120);
export const newAgentIdentity = () => `${AGENT_PREFIX}${randomBytes(16).toString('hex')}`;

export interface LiveKitProject { url: string; apiKey: string; apiSecret: string }

export class LiveKitRooms implements CallRooms {
  private readonly service: RoomServiceClient;
  private readonly callServices = new Map<string, { service: RoomServiceClient; now: () => number }>();

  constructor(private readonly project: LiveKitProject, private readonly now: () => number = Date.now) {
    this.service = this.client(now);
  }

  private client(now: () => number): RoomServiceClient {
    return new RoomServiceClient(this.project.url, this.project.apiKey, this.project.apiSecret, {
      failover: false, requestTimeout: 4,
      tokenProvider: async grants => signRoomToken(this.project, grants, now(), now() + 60_000),
    });
  }

  get livekitUrl(): string {
    return this.project.url.replace(/\/+$/, '');
  }

  async createRoom(callId: string, resourceExpiresAt: number, serverNow: () => number = this.now): Promise<string> {
    const name = roomNameFor(callId);
    const service = this.client(serverNow);
    const untilExpiry = Math.ceil((resourceExpiresAt - serverNow()) / 1000);
    await service.createRoom({
      name,
      // The agent, the bridge, and one spare so a rejoining bridge is not refused while its old session times out.
      maxParticipants: 3,
      // A room nobody joined, or everybody left, closes on its own by the call's expiry at the latest.
      emptyTimeout: Math.max(10, Math.min(untilExpiry, MAX_TOKEN_MS / 1000)),
      departureTimeout: 5,
    });
    this.callServices.set(name, { service, now: serverNow });
    return name;
  }

  agentGrant(room: string, resourceExpiresAt: number): Promise<RoomGrant> {
    return this.grant(room, newAgentIdentity(), resourceExpiresAt, true);
  }

  bridgeGrant(room: string, callId: string, resourceExpiresAt: number): Promise<RoomGrant> {
    return this.grant(room, bridgeIdentityFor(callId), resourceExpiresAt, false);
  }

  async deleteRoom(room: string): Promise<void> {
    try {
      await (this.callServices.get(room)?.service ?? this.service).deleteRoom(room);
    } catch (error) {
      if (!(error instanceof ServerError && error.status === 404)) throw error;
    } finally {
      this.callServices.delete(room);
    }
  }

  private async grant(room: string, identity: string, resourceExpiresAt: number, agent: boolean): Promise<RoomGrant> {
    const now = (this.callServices.get(room)?.now ?? this.now)();
    const ttl = Math.floor((Math.min(resourceExpiresAt, now + MAX_TOKEN_MS) - now) / 1000);
    if (ttl < 1) throw new Error('call resources have expired');
    const token = new AccessToken(this.project.apiKey, this.project.apiSecret, { identity, ttl });
    token.addGrant({
      room, roomJoin: true, canPublish: true, canSubscribe: true,
      // The bridge needs no data channel. The agent sets its own state attribute, as LiveKit agents do.
      canPublishData: false, canUpdateOwnMetadata: agent,
    });
    const { identity: _identity, ...claims } = JSON.parse(token.toClaimsJson()) as Record<string, unknown>;
    const jwt = signRoomToken(this.project, claims, now, Math.min(resourceExpiresAt, now + MAX_TOKEN_MS), identity);
    return { identity, token: jwt, expiresAt: expiryOf(jwt) };
  }
}

/** The `exp` claim of a token, in Unix milliseconds. */
export function expiryOf(jwt: string): number {
  const claims = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString()) as { exp?: unknown };
  if (typeof claims.exp !== 'number') throw new Error('token has no expiry');
  return claims.exp * 1000;
}

/** Sign the SDK's grants using server-anchored absolute times, including service-operation tokens. */
export function signRoomToken(project: LiveKitProject, claims: object, now: number, expiresAt: number, identity?: string): string {
  // One second of tolerance for the relay transit estimate. Expiry never exceeds the resource deadline or two hours.
  const nbf = Math.floor(now / 1000) - 1;
  const exp = Math.min(Math.floor(expiresAt / 1000), nbf + MAX_TOKEN_MS / 1000);
  if (!Number.isFinite(nbf) || !Number.isFinite(exp) || exp <= Math.floor(now / 1000)) throw new Error('call resources have expired');
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ ...claims, iss: project.apiKey, ...(identity ? { sub: identity } : {}), nbf, exp })).toString('base64url');
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${createHmac('sha256', project.apiSecret).update(unsigned).digest('base64url')}`;
}
