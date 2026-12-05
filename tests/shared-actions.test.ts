import { describe, expect, it, vi } from 'vitest';
import { ChertControl } from '../src/chert/control.js';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const LINE = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const MESSAGE = '44444444-4444-4444-8444-444444444444';
const target = { lineId: LINE, recipient: '+15550000100' };

function client(data: unknown) {
  const requests: Request[] = [];
  const control = new ChertControl('https://chert.example', async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({ data });
  });
  return { control, requests };
}

describe('shared messaging action client', () => {
  it.each(['ftk_test', 'fna_test'])('checks line capabilities with normal authorization (%s)', async token => {
    const { control, requests } = client({ typing: true, reactions: false, reason: 'not_qualified' });
    expect(await control.sharedMessageCapabilities(token, PROJECT, target)).toEqual({ typing: true, reactions: false, reason: 'not_qualified' });
    const request = requests[0]!;
    const body = await request.json();
    expect(request.headers.get('authorization')).toBe(`Bearer ${token}`);
    expect(token.startsWith('fna_') ? body.path : new URL(request.url).pathname).toBe('/api/v1/shared-messages/capabilities');
    expect(token.startsWith('fna_') ? body.body : body).toEqual({ line_id: LINE, recipient: target.recipient });
  });

  it.each(['ftk_test', 'fna_test'])('sends typing session ordering through normal authorization (%s)', async token => {
    const { control, requests } = client({ status: 'accepted', state: 'typing', typing_id: SESSION, sequence: 1 });
    await control.setSharedTyping(token, PROJECT, { ...target, state: 'typing', typingId: SESSION, sequence: 1 });
    const request = requests[0]!;
    const body = await request.json();
    expect(token.startsWith('fna_') ? body.path : new URL(request.url).pathname).toBe('/api/v1/shared-messages/typing');
    expect(token.startsWith('fna_') ? body.body : body).toEqual({ line_id: LINE, recipient: target.recipient, state: 'typing', typing_id: SESSION, sequence: 1 });
  });

  it.each(['add', 'remove'] as const)('supports explicit reaction %s with durable idempotency', async action => {
    const { control, requests } = client({ status: 'accepted', message_id: MESSAGE, reaction: 'love', action, part_index: 0 });
    await control.reactToSharedMessage('fna_test', PROJECT, { ...target, messageId: MESSAGE, reaction: 'love', action }, 'reaction-key');
    expect(await requests[0]!.json()).toEqual({ method: 'POST', path: `/api/v1/shared-messages/${MESSAGE}/reactions`,
      body: { line_id: LINE, recipient: target.recipient, reaction: 'love', action, part_index: 0 }, idempotency_key: 'reaction-key' });
  });

  it('preserves reaction part targeting and the direct project key path', async () => {
    const { control, requests } = client({ status: 'accepted', message_id: MESSAGE, reaction: 'question', action: 'add', part_index: 2 });
    await control.reactToSharedMessage('ftk_test', PROJECT, { ...target, messageId: MESSAGE, reaction: 'question', action: 'add', partIndex: 2 }, 'reaction-key');
    expect(requests[0]!.headers.get('idempotency-key')).toBe('reaction-key');
    expect(requests[0]!.headers.get('x-chert-project-id')).toBe(PROJECT);
    expect((await requests[0]!.json()).part_index).toBe(2);
  });

  it('refuses an invalid public message id before constructing a route', async () => {
    const { control, requests } = client({});
    await expect(control.reactToSharedMessage('ftk_test', PROJECT, {
      ...target, messageId: '..', reaction: 'love', action: 'add',
    }, 'reaction-key')).rejects.toMatchObject({ code: 'message_id_invalid' });
    expect(requests).toHaveLength(0);
  });

  it('rejects success without a matching operation receipt', async () => {
    const { control } = client({ status: 'accepted', state: 'typing', typing_id: SESSION, sequence: 9 });
    await expect(control.setSharedTyping('ftk_test', PROJECT, { ...target, state: 'typing', typingId: SESSION, sequence: 1 })).rejects.toMatchObject({ code: 'response_invalid' });
    await expect(client({}).control.sharedMessageCapabilities('ftk_test', PROJECT, target)).rejects.toMatchObject({ code: 'response_invalid' });
  });

  it.each(['ftk_test', 'fna_test'])('preserves cancellation through the authorization adapter (%s)', async token => {
    const abort = new AbortController();
    const fetcher = vi.fn(async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    }));
    const control = new ChertControl('https://chert.example', fetcher);
    const work = control.setSharedTyping(token, PROJECT, { ...target, state: 'stopped', typingId: SESSION, sequence: 2 }, abort.signal);
    abort.abort();
    await expect(work).rejects.toMatchObject({ kind: 'network' });
    expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });
});
