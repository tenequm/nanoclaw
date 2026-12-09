/**
 * Ask-question keyboard builder: callback_data 64-byte guard.
 *
 * Telegram's callback_data is hard-capped at 64 bytes UTF-8. Overflow
 * means the host's onAction handler receives a truncated value. The
 * builder drops overflow options with a non-empty skippedLabels[] so the
 * caller can log a clear error — we never silently ship a garbled row.
 */
import { describe, expect, it } from 'vitest';

import type { NormalizedOption } from '../ask-question.js';
import {
  buildAskQuestionKeyboard,
  composeSelectedCard,
  encodeCallbackData,
  resolvedCardBody,
  parseCallbackData,
} from './ask-question.js';

describe('buildAskQuestionKeyboard', () => {
  it('builds one row per option when under the 64-byte limit', () => {
    const options: NormalizedOption[] = [
      { label: 'Yes', selectedLabel: 'Yes', value: 'yes' },
      { label: 'No', selectedLabel: 'No', value: 'no' },
    ];
    const { keyboard, skippedLabels } = buildAskQuestionKeyboard('q1', options);
    expect(skippedLabels).toEqual([]);
    expect(keyboard.inline_keyboard).toHaveLength(2);
  });

  it('colours buttons by option style and leaves default and unstyled buttons alone', () => {
    const options: NormalizedOption[] = [
      { label: 'Approve', selectedLabel: 'Approve', value: 'a', style: 'primary' },
      { label: 'Reject', selectedLabel: 'Reject', value: 'r', style: 'danger' },
      { label: 'Later', selectedLabel: 'Later', value: 'l', style: 'default' },
      { label: 'Skip', selectedLabel: 'Skip', value: 's' },
    ];
    const { keyboard } = buildAskQuestionKeyboard('q1', options);
    expect(keyboard.inline_keyboard.map((row) => (row[0] as { style?: string }).style)).toEqual([
      'primary',
      'danger',
      undefined,
      undefined,
    ]);
  });

  it('drops options whose callback_data overflows 64 bytes', () => {
    const big = 'x'.repeat(70); // 70 bytes — encoded as "ncq:q1:<70 x>" > 64
    const options: NormalizedOption[] = [
      { label: 'ok', selectedLabel: 'ok', value: 'ok' },
      { label: 'big-one', selectedLabel: 'big-one', value: big },
    ];
    const { keyboard, skippedLabels } = buildAskQuestionKeyboard('q1', options);
    expect(skippedLabels).toEqual(['big-one']);
    expect(keyboard.inline_keyboard).toHaveLength(1);
  });

  it('encode/parse round-trips simple values', () => {
    const encoded = encodeCallbackData('q1', 'option-a');
    expect(encoded).toBe('ncq:q1:option-a');
    expect(parseCallbackData(encoded)).toEqual({ questionId: 'q1', value: 'option-a' });
  });

  it('parse preserves colons in the value portion', () => {
    const encoded = encodeCallbackData('q1', 'a:b:c');
    expect(parseCallbackData(encoded)).toEqual({ questionId: 'q1', value: 'a:b:c' });
  });

  it('parse returns null for malformed data', () => {
    expect(parseCallbackData('not-a-prefix')).toBeNull();
    expect(parseCallbackData('ncq:')).toBeNull();
  });
});

describe('composeSelectedCard', () => {
  const render = {
    title: '🔧 Self-modification request',
    options: [
      { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve' },
      { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject' },
    ] satisfies NormalizedOption[],
  };

  it('uses the selectedLabel from render metadata with an actor byline', () => {
    expect(composeSelectedCard(render, 'approve', 'ignored current text', 'Alex')).toBe(
      '🔧 Self-modification request\n\n✅ Approved · Alex',
    );
  });

  it('omits the byline when no actor name is known', () => {
    expect(composeSelectedCard(render, 'reject', '', '')).toBe('🔧 Self-modification request\n\n❌ Rejected');
  });

  it('falls back to the value for an option missing from render metadata', () => {
    expect(composeSelectedCard(render, 'mystery', '', '')).toBe('🔧 Self-modification request\n\nmystery');
  });

  it('appends to the current card text when render metadata is gone', () => {
    expect(composeSelectedCard(undefined, 'approve', 'Original question body', 'Alex')).toBe(
      'Original question body\n\napprove · Alex',
    );
  });
});

describe('resolvedCardBody', () => {
  const render = {
    title: 'Self-modification request',
    options: [{ label: 'Approve', selectedLabel: 'Approved', value: 'approve' }] satisfies NormalizedOption[],
  };

  it('shows the choice only for an accepted click', () => {
    expect(resolvedCardBody('accepted', render, 'approve', '', 'Alex')).toBe(
      'Self-modification request\n\nApproved · Alex',
    );
  });

  it('says a closed request is gone, without an actor', () => {
    expect(resolvedCardBody('closed', render, 'approve', '', 'Alex')).toBe(
      'Self-modification request\n\nNo longer available',
    );
    expect(resolvedCardBody('closed', undefined, 'approve', 'Original question', 'Alex')).toBe(
      'Original question\n\nNo longer available',
    );
  });

  it('leaves the card as it is for a refused, ignored or failed click', () => {
    expect(resolvedCardBody('refused', render, 'approve', '', 'Alex')).toBeNull();
    expect(resolvedCardBody('ignored', render, 'approve', '', 'Alex')).toBeNull();
    expect(resolvedCardBody(undefined, render, 'approve', '', 'Alex')).toBeNull();
  });
});
