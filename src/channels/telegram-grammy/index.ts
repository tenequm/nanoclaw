/**
 * telegram-grammy channel adapter.
 *
 * Effect-TS v4 island inside the Promise-based host. All internal logic is
 * Effect-native; the public `ChannelAdapter` methods bridge Effect to Promise
 * at the boundary via `ManagedRuntime.runPromise`/`runFork`. Delivery errors
 * are logged and rejected so the host owns retry and terminal failure state.
 *
 * Activated when `TELEGRAM_BOT_TOKEN` is set. Its channel type is `telegram`.
 * It replaces the Chat SDK Telegram adapter installed by `/add-telegram`;
 * the two cannot coexist because both register the same channel type.
 *
 * This folder is Effect-TS v4. Use `Effect.gen`/`Effect.fn`. No try/catch
 * outside of `Effect.tryPromise`. All errors typed via
 * `Schema.TaggedErrorClass`.
 */
import { Effect, Semaphore } from 'effect';
import type { Context } from 'grammy';

import type { ChannelAdapter, ChannelDefaults, ChannelSetup, ConversationInfo, OutboundMessage } from '../adapter.js';
import { registerChannelAdapter } from '../channel-registry.js';
import { readEnvFile } from '../../env.js';
import { log } from '../../log.js';

import { resolveQuestionRender } from '../question-render-registry.js';

// Registers the Telegram prose of the agents' project documents.
import './agent-docs.js';
import { materializeAll } from './attachments.js';
import { parseCallbackData, resolvedCardBody } from './ask-question.js';
import { renderFS } from './formatter.js';
import {
  callbackCardAddress,
  parseChatId,
  parseTopicId,
  resolveMessageThreadId,
  toInboundMessage,
  toReactionInbound,
  type InboundContent,
  type ReactionUpdatePayload,
} from './inbound.js';
import { rememberTopicMessage, resolveTopicPlatformId } from './topic-map.js';
import { tryPair } from './pairing-interceptor.js';
import { dispatchOutbound, rememberInboundMessage } from './outbound.js';
import { runSupervisedPolling } from './supervise.js';
import { buildRuntime, type AdapterRuntime } from './runtime.js';
import { installChatCommands } from './commands/index.js';
import { AdapterConfigService, BotService, type PairingService, TELEGRAM_DEFAULTS } from './services.js';

const CHANNEL_TYPE = 'telegram';
const MAX_CONCURRENT_UPDATES = 16;

function isInboundContent(value: unknown): value is InboundContent {
  return typeof value === 'object' && value !== null && 'text' in (value as Record<string, unknown>);
}

class TelegramGrammyAdapter implements ChannelAdapter {
  readonly name = CHANNEL_TYPE;
  readonly channelType = CHANNEL_TYPE;
  readonly supportsThreads = false;
  readonly defaults: ChannelDefaults = TELEGRAM_DEFAULTS;

  private runtime: AdapterRuntime | null = null;
  private connected = false;

  constructor(
    private readonly token: string,
    private readonly apiRootRaw: string | undefined,
    private readonly maxFileMbRaw: string | undefined,
    private readonly localFilesDirRaw: string | undefined,
  ) {}

  async setup(hostConfig: ChannelSetup): Promise<void> {
    const runtime = buildRuntime({
      token: this.token,
      apiRootRaw: this.apiRootRaw,
      maxFileMbRaw: this.maxFileMbRaw,
      localFilesDirRaw: this.localFilesDirRaw,
      hostConfig,
    });
    this.runtime = runtime;

    await runtime.runPromise(
      Effect.gen(function* () {
        const { bot, me } = yield* BotService;
        const botUsername = me.username ?? null;
        const botUserId = me.id;

        const { onInbound, onAction } = yield* AdapterConfigService;

        // Native chat-command binding (/status /model /config /restart /voice).
        // Installs bot.catch FIRST, then bot.use(menu), then bot.use(commandGroup),
        // then runs the startup scope janitor - all BEFORE the message /
        // callback_query handlers below so the menu plugin claims its own
        // callbacks and the `ncq:` handler stays last as the catch-all.
        yield* installChatCommands(bot, runtime);

        const inboundConcurrency = Semaphore.makeUnsafe(MAX_CONCURRENT_UPDATES);
        const chatSemaphores = new Map<
          string,
          { readonly semaphore: ReturnType<typeof Semaphore.makeUnsafe>; pending: number }
        >();

        const handleInbound = Effect.fn('telegram-grammy.handleInbound')(function* (ctx: Context) {
          const envelope = toInboundMessage(ctx, botUsername, botUserId);
          if (!envelope) return;

          const { platformId, threadId, message } = envelope;
          const chat = ctx.chat;
          if (!chat || !ctx.msg) return;
          const chatId = chat.id;

          // Forum topic → remember which topic this message lives in so a
          // later `message_reaction` update (which carries no topic id) can
          // be attributed to the right per-topic messaging group.
          if (parseTopicId(platformId) !== undefined) {
            rememberTopicMessage(chatId, ctx.msg.message_id, platformId);
          }

          if (
            isInboundContent(message.content) &&
            message.content.attachments.some((attachment) => attachment.fileId)
          ) {
            const content = message.content;
            message.materialize = () => runtime.runPromise(materializeAll(content.attachments));
          }

          const isGroup = chat.type !== 'private';
          const chatName = chat.type === 'private' ? null : ((chat as { title?: string }).title ?? null);

          const paired = yield* tryPair(chatId, platformId, isGroup, chatName, message);
          if (paired) return;

          rememberInboundMessage(ctx.update, platformId);
          yield* onInbound(platformId, threadId, message);
        });

        const dispatchUpdate = (
          ctx: Context,
          label: string,
          effect: Effect.Effect<void, never, BotService | PairingService>,
        ): void => {
          const chatKey = ctx.chat ? String(ctx.chat.id) : `update:${ctx.update.update_id}`;
          let entry = chatSemaphores.get(chatKey);
          if (!entry) {
            entry = { semaphore: Semaphore.makeUnsafe(1), pending: 0 };
            chatSemaphores.set(chatKey, entry);
          }
          entry.pending++;

          const handled = effect.pipe(
            Effect.catchCause((cause) => Effect.logError(`telegram-grammy: ${label} handler failed`, { cause })),
          );
          const running = runtime.runPromise(entry.semaphore.withPermit(inboundConcurrency.withPermit(handled)));
          const releaseEntry = () => {
            entry.pending--;
            if (entry.pending === 0 && chatSemaphores.get(chatKey) === entry) chatSemaphores.delete(chatKey);
          };
          void running.then(releaseEntry, releaseEntry);
        };

        const handleCallbackQuery = Effect.fn('telegram-grammy.handleCallbackQuery')(function* (ctx: Context) {
          const data = ctx.callbackQuery?.data;
          if (!data) return;
          const parsed = parseCallbackData(data);
          yield* Effect.tryPromise({
            try: () => ctx.answerCallbackQuery(),
            catch: (err) => err,
          }).pipe(Effect.catchCause(() => Effect.void));
          if (!parsed) return;

          // Resolve render metadata BEFORE dispatching onAction — registered
          // handlers delete the pending row, and the selected-state labels go
          // with it. Mirrors chat-sdk-bridge's ordering.
          const render = yield* Effect.tryPromise({
            try: () => resolveQuestionRender(parsed.questionId),
            catch: (err) => err,
          }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
          const user = ctx.from;
          const cbMsg = ctx.callbackQuery?.message;
          // Handed to the host now so a chat's clicks reach it in order. Its decision
          // is awaited off this chat's queue, which one slow decision must not hold.
          const decided = Promise.resolve(
            onAction(
              parsed.questionId,
              parsed.value,
              user ? String(user.id) : '',
              cbMsg ? callbackCardAddress(cbMsg) : undefined,
            ),
          ).then(
            (outcome) => outcome ?? undefined,
            (err: unknown) => {
              log.error('Failed to handle question response', { questionId: parsed.questionId, err });
              return undefined;
            },
          );
          // A deferred card (gateway approval) is finalized by core once it has
          // authorized the click; editing here would show a decision core may refuse.
          if (render?.deferResolution || !cbMsg) return;

          // Show only what the host did: rewrite the body to the selected state and
          // drop the keyboard once the click is accepted, so a refused one keeps its buttons.
          const actorName = user?.first_name ?? user?.username ?? '';
          const currentText = 'text' in cbMsg && typeof cbMsg.text === 'string' ? cbMsg.text : '';
          const showOutcome = Effect.gen(function* () {
            const outcome = yield* Effect.promise(() => decided);
            const body = resolvedCardBody(outcome, render, parsed.value, currentText, actorName);
            if (body === null) return;
            const fs = renderFS(body);
            yield* Effect.tryPromise({
              try: () => ctx.api.editMessageText(cbMsg.chat.id, cbMsg.message_id, fs.text, { entities: fs.entities }),
              catch: (err) => err,
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning('telegram-grammy: failed to update card after action', { cause }),
              ),
            );
          });
          yield* Effect.forkDetach(showOutcome);
        });

        bot.on('message', (ctx) => {
          dispatchUpdate(ctx, 'inbound', handleInbound(ctx));
        });
        bot.on('edited_message', (ctx) => {
          dispatchUpdate(ctx, 'inbound', handleInbound(ctx));
        });
        bot.on('callback_query:data', (ctx) => {
          dispatchUpdate(ctx, 'callback_query', handleCallbackQuery(ctx));
        });
        bot.on('message_reaction', (ctx) => {
          const upd = (ctx.update as { message_reaction?: ReactionUpdatePayload }).message_reaction;
          if (!upd) return;
          const envelope = toReactionInbound(upd);
          if (!envelope) return;
          // Reaction updates carry no topic id — attribute via the message
          // map recorded on inbound/outbound; fall back to the base chat id.
          const reactionPlatformId = resolveTopicPlatformId(upd.chat.id, upd.message_id) ?? envelope.platformId;
          dispatchUpdate(ctx, 'message_reaction', onInbound(reactionPlatformId, envelope.threadId, envelope.message));
        });

        // Fork supervised polling as a detached fiber — lives for the
        // ManagedRuntime's scope and gets interrupted on dispose.
        yield* Effect.forkDetach(
          runSupervisedPolling({
            allowedUpdates: ['message', 'edited_message', 'callback_query', 'message_reaction'],
          }),
        );
      }),
    );

    this.connected = true;
  }

  async teardown(): Promise<void> {
    this.connected = false;
    const rt = this.runtime;
    if (!rt) return;
    this.runtime = null;
    await rt.dispose().catch((err: unknown) => {
      log.warn('telegram-grammy: runtime dispose failed', { err });
    });
  }

  isConnected(): boolean {
    return this.connected;
  }

  /** A private chat's id is its user's id: the DM address is the handle in this adapter's platform-id form. */
  async openDM(userHandle: string): Promise<string> {
    return `telegram:${userHandle}`;
  }

  async deliver(platformId: string, threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
    const rt = this.runtime;
    if (!rt) return undefined;
    return rt.runPromise(
      dispatchOutbound(platformId, threadId, message).pipe(
        Effect.catch((err) =>
          Effect.gen(function* () {
            yield* Effect.logError('telegram-grammy: deliver failed', { err });
            return yield* Effect.fail(err);
          }),
        ),
      ),
    );
  }

  async setTyping(platformId: string, threadId: string | null): Promise<void> {
    const rt = this.runtime;
    if (!rt) return;
    await rt.runPromise(
      Effect.gen(function* () {
        const { bot } = yield* BotService;
        let chatId: number;
        try {
          chatId = parseChatId(platformId);
        } catch {
          return; // typing is best-effort; a malformed id is not worth a log storm
        }
        const messageThreadId = resolveMessageThreadId(platformId, threadId);
        yield* Effect.tryPromise({
          try: () =>
            bot.api.sendChatAction(chatId, 'typing', {
              message_thread_id: messageThreadId,
            }),
          catch: (err) => err,
        }).pipe(
          Effect.catch((err) =>
            Effect.sync(() => log.warn('telegram-grammy: setTyping failed', { chatId, err: String(err) })),
          ),
        );
      }),
    );
  }

  async syncConversations(): Promise<ConversationInfo[]> {
    // Telegram bots cannot enumerate their chats via the Bot API — conversations
    // are discovered organically via inbound messages + pairing. Return empty
    // so the host doesn't mistake "no known chats" for an unreachable channel.
    return [];
  }
}

registerChannelAdapter(CHANNEL_TYPE, {
  defaults: TELEGRAM_DEFAULTS,
  factory: () => {
    const env = readEnvFile([
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_API_ROOT',
      'TELEGRAM_MAX_FILE_MB',
      'TELEGRAM_LOCAL_FILES_DIR',
    ]);
    if (!env.TELEGRAM_BOT_TOKEN) return null;
    return new TelegramGrammyAdapter(
      env.TELEGRAM_BOT_TOKEN,
      env.TELEGRAM_API_ROOT,
      env.TELEGRAM_MAX_FILE_MB,
      env.TELEGRAM_LOCAL_FILES_DIR,
    );
  },
});

export { TelegramGrammyAdapter, TELEGRAM_DEFAULTS };
