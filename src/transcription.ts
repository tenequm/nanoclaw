import fs from 'node:fs';
import { extname } from 'node:path';

import { ApiError, AudioTranscriptionConfigMode, GoogleGenAI } from '@google/genai';
import OpenAI, { toFile } from 'openai';

import { parseVoiceLanguages } from './channels/voice-mode-protocol.js';
import { readEnvFile } from './env.js';
import { log } from './log.js';

const TIMEOUT_MS = 60_000;

function transcriptionEnv() {
  const env = readEnvFile([
    'VOICE_TRANSCRIPTION_PROVIDER',
    'OPENAI_API_KEY',
    'VOICE_MODE_GEMINI_API_KEY',
    'VOICE_MODE_LANGUAGES',
  ]);
  return (key: string) => {
    if (key === 'OPENAI_API_KEY' || key === 'VOICE_TRANSCRIPTION_PROVIDER') return process.env[key] || env[key];
    return env[key];
  };
}

export function transcriptionConfig(read: (key: string) => string | undefined = transcriptionEnv()) {
  const provider = read('VOICE_TRANSCRIPTION_PROVIDER') || 'openai';
  if (provider === 'openai') return { provider, key: read('OPENAI_API_KEY') };
  if (provider === 'gemini')
    return { provider, key: read('VOICE_MODE_GEMINI_API_KEY'), languages: read('VOICE_MODE_LANGUAGES') };
  return null;
}

async function transcribeGemini(
  key: string,
  filePath: string,
  filename?: string,
  signal?: AbortSignal,
  languages?: string,
) {
  const ext = extname(filename || filePath)
    .slice(1)
    .toLowerCase();
  const mimeType = ext === 'oga' ? 'audio/ogg' : ext === 'mp3' ? 'audio/mpeg' : 'audio/' + ext;
  const data = await fs.promises.readFile(filePath, { encoding: 'base64', signal });
  // Keep the worker key and recording on the Gemini API even if the SDK has global endpoint overrides.
  const gemini = new GoogleGenAI({
    apiKey: key,
    vertexai: false,
    httpOptions: {
      baseUrl: 'https://generativelanguage.googleapis.com',
      timeout: TIMEOUT_MS,
      retryOptions: { attempts: 2 },
    },
  });
  const response = await gemini.models.generateContent({
    model: 'gemini-transcribe-1',
    contents: [{ inlineData: { data, mimeType } }],
    config: {
      abortSignal: signal,
      audioTranscriptionConfig: {
        mode: AudioTranscriptionConfigMode.VERBATIM,
        languageCodes: parseVoiceLanguages(languages),
      },
    },
  });
  return response.text;
}

async function transcribeOpenAI(key: string, filePath: string, filename?: string, signal?: AbortSignal) {
  const openai = new OpenAI({ apiKey: key, timeout: TIMEOUT_MS, maxRetries: 1 });
  const stream = fs.createReadStream(filePath, { signal });
  const response = await openai.audio.transcriptions.create(
    {
      model: 'gpt-transcribe',
      file: filename ? await toFile(stream, filename) : stream,
    },
    { signal },
  );
  return response.text;
}

export async function transcribeAudio(
  filePath: string,
  filename?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const config = transcriptionConfig();
  if (!config?.key) {
    log.warn('Voice transcription disabled: missing key or unknown provider');
    return null;
  }
  const gemini = config.provider === 'gemini';
  try {
    const size = fs.statSync(filePath).size;
    if (size > 25 * 1024 * 1024) {
      log.warn('Audio file exceeds transcription size limit', { size });
      return null;
    }
    const text = gemini
      ? await transcribeGemini(config.key, filePath, filename, signal, config.languages)
      : await transcribeOpenAI(config.key, filePath, filename, signal);
    if (text == null) return null;
    log.info('Transcribed voice message', { chars: text.length });
    return text;
  } catch (error) {
    if (signal?.aborted) return null;
    const status = error instanceof OpenAI.APIError || error instanceof ApiError ? error.status : undefined;
    let reason = 'unknown';
    if (
      error instanceof OpenAI.APIConnectionTimeoutError ||
      status === 408 ||
      (error instanceof Error && error.name === 'AbortError')
    )
      reason = 'timeout';
    else if (status === 401 || status === 403) reason = 'auth';
    else if (error instanceof OpenAI.APIError && error.code === 'insufficient_quota') reason = 'quota';
    else if (status === 429) reason = 'rate_limit';
    else if (status) reason = 'http';
    else if (error instanceof OpenAI.APIConnectionError || (gemini && error instanceof TypeError))
      reason = 'connection';
    log.error(gemini ? 'Gemini transcription failed' : 'OpenAI transcription failed', { reason, status });
    return null;
  }
}
