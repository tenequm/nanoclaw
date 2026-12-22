/**
 * Slack tells a send into a gone thread apart from every other
 * failure, and hands that test to the bridge. Error shapes are the ones the
 * installed Chat SDK adapters throw: the platform error, often wrapped in the
 * adapter's NetworkError under `originalError`.
 */
import { describe, expect, it, vi } from 'vitest';

import type { ChannelRegistration } from './adapter.js';

const { registrations, bridgeConfigs } = vi.hoisted(() => ({
  registrations: new Map<string, ChannelRegistration>(),
  bridgeConfigs: [] as Array<Record<string, unknown>>,
}));

vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (name: string, registration: ChannelRegistration) => registrations.set(name, registration),
}));
vi.mock('./chat-sdk-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./chat-sdk-bridge.js')>()),
  createChatSdkBridge: (config: Record<string, unknown>) => {
    bridgeConfigs.push(config);
    return {};
  },
}));
vi.mock('../env.js', () => ({
  readEnvFile: (keys: string[]) =>
    Object.fromEntries(
      keys.filter((k) => k.startsWith('SLACK_') && !k.endsWith('INSTANCES')).map((k) => [k, 'test-value']),
    ),
}));

import { isSlackThreadNotFound } from './slack.js';

/** The adapter's wrapper: `@chat-adapter/shared` NetworkError keeps the cause as `originalError`. */
function networkError(message: string, originalError?: unknown): Error {
  return Object.assign(new Error(message), { name: 'NetworkError', code: 'NETWORK_ERROR', originalError });
}

function slackPlatformError(code: string): Error {
  return Object.assign(new Error(`An API error occurred: ${code}`), {
    code: 'slack_webapi_platform_error',
    data: { ok: false, error: code },
  });
}

describe('Slack: a gone thread', () => {
  it.each(['thread_not_found', 'message_not_found', 'invalid_thread_ts'])('%s is a gone thread', (code) => {
    expect(isSlackThreadNotFound(slackPlatformError(code))).toBe(true);
    expect(isSlackThreadNotFound(new Error('send failed', { cause: slackPlatformError(code) }))).toBe(true);
    expect(isSlackThreadNotFound(networkError('send failed', slackPlatformError(code)))).toBe(true);
  });

  it.each(['channel_not_found', 'is_archived', 'not_in_channel', 'ratelimited', 'restricted_action_thread_locked'])(
    '%s is not',
    (code) => {
      expect(isSlackThreadNotFound(slackPlatformError(code))).toBe(false);
    },
  );

  it('a bare code, or the Web API message, is read exactly', () => {
    expect(isSlackThreadNotFound(Object.assign(new Error('send failed'), { code: 'thread_not_found' }))).toBe(true);
    expect(isSlackThreadNotFound(new Error('An API error occurred: invalid_thread_ts'))).toBe(true);
    expect(isSlackThreadNotFound(new Error('An API error occurred: channel_not_found (thread_not_found)'))).toBe(false);
    expect(isSlackThreadNotFound(new Error('upload failed: thread_not_found'))).toBe(false);
    // The platform code decides before anything it wraps.
    expect(
      isSlackThreadNotFound(
        Object.assign(slackPlatformError('ratelimited'), { cause: slackPlatformError('thread_not_found') }),
      ),
    ).toBe(false);
  });

  it.each(['ratelimited', 'channel_not_found'])('an outer bare %s decides before a gone thread it wraps', (code) => {
    const outer = (inner: unknown) => Object.assign(new Error('send failed'), { code, cause: inner });
    expect(isSlackThreadNotFound(outer(slackPlatformError('thread_not_found')))).toBe(false);
    expect(isSlackThreadNotFound(outer(Object.assign(new Error('x'), { code: 'thread_not_found' })))).toBe(false);
  });

  it('a server or network error is not', () => {
    const http = Object.assign(new Error('An HTTP protocol error occurred: statusCode = 503'), {
      code: 'slack_webapi_http_error',
      statusCode: 503,
    });
    expect(isSlackThreadNotFound(http)).toBe(false);
    expect(isSlackThreadNotFound(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(false);
    expect(isSlackThreadNotFound('thread_not_found')).toBe(false);
  });
});

describe('the channel hands its test to the bridge', () => {
  it('slack', async () => {
    bridgeConfigs.length = 0;
    await registrations.get('slack')!.factory();
    expect(bridgeConfigs).toHaveLength(1);
    expect(bridgeConfigs[0].isThreadNotFoundError).toBe(isSlackThreadNotFound);
  });
});
