/**
 * Ask-question inline keyboard builder.
 *
 * Telegram caps callback_data at 64 bytes (UTF-8). We encode as
 * `ncq:<questionId>:<value>` to match the `ncq:` prefix handler in
 * chat-sdk-bridge.ts and index.ts. Options whose encoded data overflow 64
 * bytes are skipped with a log warning — we can't silently truncate or the
 * host's onAction handler would receive a garbled value.
 */
import { InlineKeyboard } from 'grammy';

import type { NormalizedOption, OptionStyle } from '../ask-question.js';
import type { ResponseOutcome } from '../../response-registry.js';

const CALLBACK_DATA_LIMIT = 64;

/** Telegram colours buttons since Bot API 9.4: primary is blue, danger red; `default` keeps the client's own. */
const BUTTON_STYLE: Record<OptionStyle, 'primary' | 'danger' | undefined> = {
  primary: 'primary',
  danger: 'danger',
  default: undefined,
};

/** Encode an ask-question option into the 64-byte callback_data slot. */
export function encodeCallbackData(questionId: string, value: string): string {
  return `ncq:${questionId}:${value}`;
}

export interface BuildKeyboardResult {
  keyboard: InlineKeyboard;
  skippedLabels: string[];
}

/**
 * Build an inline keyboard with one row per option.
 *
 * Telegram doesn't auto-wrap long rows; we give each option its own row so
 * long labels render consistently across mobile/desktop. If a consumer
 * wants side-by-side buttons, they can batch options in the payload.
 */
export function buildAskQuestionKeyboard(
  questionId: string,
  options: readonly NormalizedOption[],
): BuildKeyboardResult {
  const kb = new InlineKeyboard();
  const skippedLabels: string[] = [];
  let first = true;
  for (const opt of options) {
    const data = encodeCallbackData(questionId, opt.value);
    if (Buffer.byteLength(data, 'utf8') > CALLBACK_DATA_LIMIT) {
      skippedLabels.push(opt.label);
      continue;
    }
    if (!first) kb.row();
    kb.text(opt.label, data);
    const style = BUTTON_STYLE[opt.style ?? 'default'];
    if (style) kb.style(style);
    first = false;
  }
  return { keyboard: kb, skippedLabels };
}

/**
 * Compose the card body shown after an option is tapped: title + the
 * selected label + who acted, matching chat-sdk-bridge's onAction edit.
 * Without render metadata, fall back to appending the selected value to the
 * card's current text so context is preserved.
 */
export function composeSelectedCard(
  render: { title: string; options: readonly NormalizedOption[] } | undefined,
  selectedValue: string,
  currentText: string,
  actorName: string,
): string {
  const matched = render?.options.find((o) => o.value === selectedValue);
  const selectedLabel = matched?.selectedLabel ?? selectedValue;
  const byLine = actorName ? ` · ${actorName}` : '';
  return render?.title
    ? `${render.title}\n\n${selectedLabel}${byLine}`
    : `${currentText}\n\n${selectedLabel}${byLine}`.trim();
}

/** Matches chat-sdk-bridge's resolution for a card whose request is gone. */
const CLOSED_RESOLUTION = 'No longer available';

/**
 * The card body once the host has decided on a click, or null to leave the card
 * as it is: only an accepted click shows the choice, and a closed request says it
 * is gone. A refused click keeps its buttons; an ignored one (already decided,
 * expired, not ours) changes nothing.
 */
export function resolvedCardBody(
  outcome: ResponseOutcome | undefined,
  render: { title: string; options: readonly NormalizedOption[] } | undefined,
  selectedValue: string,
  currentText: string,
  actorName: string,
): string | null {
  if (outcome === 'accepted') return composeSelectedCard(render, selectedValue, currentText, actorName);
  if (outcome === 'closed')
    return composeSelectedCard(render && { ...render, options: [] }, CLOSED_RESOLUTION, currentText, '');
  return null;
}

/** Parse the `ncq:<questionId>:<value>` callback data produced by the keyboard. */
export function parseCallbackData(data: string): { questionId: string; value: string } | null {
  if (!data.startsWith('ncq:')) return null;
  const colon = data.indexOf(':', 4);
  if (colon === -1) return null;
  return { questionId: data.slice(4, colon), value: data.slice(colon + 1) };
}
