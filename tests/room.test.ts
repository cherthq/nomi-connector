import { describe, expect, it, vi } from 'vitest';
import { LiveKitRooms, MAX_TOKEN_MS, signRoomToken, expiryOf, roomNameFor } from '../src/voice/room.js';

const project = { url: 'wss://project.livekit.example', apiKey: 'APItestkey', apiSecret: 'a-test-secret-that-is-long-enough-1234567890' };

function claims(jwt: string): Record<string, any> {
  return JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString());
}

describe('call rooms', () => {
  const rooms = new LiveKitRooms(project);

  it('names the room after the call', () => {
    expect(roomNameFor('ABC-123')).toBe('nomi-abc-123');
  });

  it('mints the bridge token Chert expects: one room, join, publish, subscribe, no data, its own identity', async () => {
    const now = Date.now();
    const grant = await rooms.bridgeGrant('nomi-call', 'Call-1', now + 600_000);
    const c = claims(grant.token);
    expect(grant.identity).toBe('chert-bridge-Call-1');
    expect(c.sub).toBe('chert-bridge-Call-1');
    expect(c.video).toMatchObject({ room: 'nomi-call', roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
    expect(c.exp - c.nbf).toBeLessThanOrEqual(7200);
    expect(c.exp * 1000).toBeLessThanOrEqual(now + 600_000);
    expect(grant.expiresAt).toBe(c.exp * 1000);
    expect(expiryOf(grant.token)).toBe(grant.expiresAt);
  });

  it('mints a distinct random agent identity for each call', async () => {
    const now = Date.now();
    const a = await rooms.agentGrant('nomi-call', now + 600_000);
    const b = await rooms.agentGrant('nomi-call', now + 600_000);
    expect(a.identity).toMatch(/^nomi-agent-[0-9a-f]{32}$/);
    expect(a.identity).not.toBe(b.identity);
    expect(claims(a.token).sub).toBe(a.identity);
    expect(claims(a.token).video).toMatchObject({ room: 'nomi-call', roomJoin: true, canPublish: true, canSubscribe: true });
  });

  it('caps every token at two hours and refuses one for expired resources', async () => {
    const now = Date.now();
    const c = claims((await rooms.bridgeGrant('nomi-call', 'c', now + 5 * MAX_TOKEN_MS)).token);
    expect(c.exp - c.nbf).toBeLessThanOrEqual(7200);
    await expect(rooms.bridgeGrant('nomi-call', 'c', now - 1000)).rejects.toThrow();
  });
});

it('signs join and service tokens on the supplied server clock even when the host is a day ahead', async () => {
  const server = Date.now();
  const spy = vi.spyOn(Date, 'now').mockReturnValue(server + 86_400_000);
  try {
    const rooms = new LiveKitRooms(project, () => server);
    const join = claims((await rooms.agentGrant('clock-test', server + 60_000)).token);
    const service = claims(signRoomToken(project, { video: { roomCreate: true } }, server, server + 60_000));
    for (const token of [join, service]) {
      expect(token.nbf * 1000).toBeLessThanOrEqual(server);
      expect(token.exp * 1000).toBeGreaterThan(server);
      expect(token.exp * 1000).toBeLessThanOrEqual(server + 60_000);
    }
  } finally { spy.mockRestore(); }
});
