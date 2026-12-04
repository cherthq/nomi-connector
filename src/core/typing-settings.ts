import { z } from 'zod';
import { typingSettingsSchema, type ChertTyping } from '../chert/typing.js';
import type { Store } from '../store/types.js';
import type { Secrets } from './secrets.js';

/** Operator input, delivered through stdin, never command arguments or logs. */
const inputSchema = z.object({ bindingId: z.string().uuid(), settings: typingSettingsSchema.nullable() }).strict();

export async function configureTyping(input: unknown, store: Store, secrets: Secrets, client: ChertTyping): Promise<void> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new Error('typing_settings_invalid');
  const { bindingId, settings } = parsed.data;
  const binding = await store.getBinding(bindingId);
  if (!binding || binding.state !== 'ready') throw new Error('typing_binding_not_ready');
  if (settings) {
    const phone = await secrets.get(bindingId, 'owner_phone');
    if (settings.projectId !== binding.chertProjectId || settings.lineId !== binding.chertLineId || settings.ownerPhone !== phone) {
      throw new Error('typing_scope_mismatch');
    }
    // Verify auth and the canonical chat ID without starting typing or sending a message.
    await client.set(settings, 'stopped');
  }
  await secrets.set(bindingId, 'chert_typing', settings ? JSON.stringify(settings) : null);
}
