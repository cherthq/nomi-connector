/**
 * The voice a call is spoken in. It suits the companion, whose Nomi profile gives a gender, and it is always one of a few
 * stock text to speech voices: the Chert line's voice, never the Nomi's own. When the gender is unknown (not read yet,
 * not given, or a value this list does not know) the configured default voice speaks.
 */

export type CompanionGender = 'female' | 'male' | 'non_binary';

export const GENDER_VOICES: Readonly<Record<CompanionGender, string>> = {
  female: 'coral',
  male: 'ash',
  non_binary: 'alloy',
};

/** The Nomi API says `Female`, `Male` or `Non Binary`; spelling and case are not relied on. */
export function genderOf(value: string | null | undefined): CompanionGender | undefined {
  const key = (value ?? '').toLowerCase().replace(/[^a-z]/g, '');
  if (key === 'female') return 'female';
  if (key === 'male') return 'male';
  if (key === 'nonbinary') return 'non_binary';
  return undefined;
}

export function voiceFor(gender: string | null | undefined, fallback: string, voices: Partial<Record<CompanionGender, string>> = GENDER_VOICES, choice?: string | null): string {
  if (isVoiceChoice(choice)) return choice;
  const known = genderOf(gender);
  return (known && voices[known]) || fallback;
}

/** Explicit choices are separate from Automatic, which preserves the existing gender/default selection. */
export const VOICE_CHOICES = ['coral', 'ash', 'alloy'] as const;
export type VoiceChoice = typeof VOICE_CHOICES[number];
export function isVoiceChoice(value: unknown): value is VoiceChoice {
  return typeof value === 'string' && (VOICE_CHOICES as readonly string[]).includes(value);
}
