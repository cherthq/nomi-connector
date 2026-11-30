import type { NomiErrorKind } from '../nomi/client.js';

/**
 * What the connector says on a call, in its own voice. A Nomi reply is spoken as Nomi wrote it, minus what a voice
 * cannot carry: roleplay actions between asterisks, emoji, links and markup. Everything else here is a short fixed
 * line in the connector voice, never words put in the Nomi's mouth.
 */

/** Said once when FaceTime can carry audio. Short: the line ends a call that hears nothing within 10 seconds. */
export function greetingFor(nomiName: string | null | undefined): string {
  const name = (nomiName ?? '').normalize('NFC').replace(/[^\p{L}\p{N} '.-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return `Hi, this is ${name || 'your Nomi'} on the Chert line. Go ahead.`;
}

/** Said while a slow reply is on its way. Short and neutral, in the line's voice. Never sent to Nomi. */
export const THINKING_CUES: readonly string[] = ['Mm, one moment.', 'Just a second.', 'Hold on a moment.', 'One sec.'];

/** Picks the next thinking cue of a call: varied, and never the same one twice in a row. */
export class ThinkingCues {
  private last: string | undefined;

  constructor(private readonly random: () => number = Math.random, private readonly cues: readonly string[] = THINKING_CUES) {}

  next(): string {
    const choices = this.cues.filter(cue => cue !== this.last);
    const pick = choices[Math.min(choices.length - 1, Math.floor(this.random() * choices.length))] ?? this.cues[0]!;
    this.last = pick;
    return pick;
  }
}

const ERROR_LINES: Record<NomiErrorKind, string> = {
  busy: 'Your Nomi is still answering something else. Try again in a moment.',
  rate_limited: 'That was a lot at once. Give it a few seconds, then try again.',
  quota_exhausted: 'Your Nomi account has reached its daily message limit.',
  unauthorized: 'Your Nomi key no longer works. Reconnect Nomi on the setup page.',
  not_found: 'This Nomi is no longer on your account. Choose a Nomi again on the setup page.',
  too_long: 'That was too long for one message. Try it in shorter parts.',
  no_reply: 'Your Nomi did not answer in time. Try again.',
  uncertain: 'The answer from your Nomi got lost on the way. Try again.',
  rejected: 'Your Nomi could not take that message.',
};

/** Said once, about 20 seconds before the call's time runs out, so the end does not come as a surprise. */
export const ENDING_SOON = 'We are almost out of time on this call.';

export function lineForError(kind: NomiErrorKind | undefined): string {
  return kind ? ERROR_LINES[kind] : ERROR_LINES.rejected;
}

const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/gi;
const BOLD_PATTERN = /\*\*([^*\n]+)\*\*/g;
const ACTION_PATTERN = /\*[^*\n]+\*/g;
/** Pictographs and the joiners, selectors, skin tones, flags and keycaps that build emoji from them. */
const EMOJI_PATTERN = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}‍︎️⃣]/gu;
const MARKUP_PATTERN = /[*_~`#>|]/g;

/** A Nomi reply made fit to be spoken. Returns an empty string when nothing speakable is left. */
export function speakable(reply: string): string {
  return reply
    .normalize('NFC')
    .replace(URL_PATTERN, ' ')
    .replace(BOLD_PATTERN, '$1')
    .replace(ACTION_PATTERN, ' ')
    .replace(EMOJI_PATTERN, '')
    .replace(MARKUP_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?;:])/g, '$1')
    .replace(/^[\s,.;:]+/, '')
    .trim();
}
