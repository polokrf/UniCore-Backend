import { RunnableLambda } from "@langchain/core/runnables";
import { ChatOpenAI } from '@langchain/openai';
import type { BaseLanguageModelInput } from "@langchain/core/language_models/base";
import { Embeddings, type EmbeddingsParams } from "@langchain/core/embeddings";
import config from "../config";

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const MAX_REQUEST_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 300;
const EMBEDDING_TIMEOUT_MS = 20_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sleep = (durationMs: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, durationMs));

/** Remove known secret shapes before an error message is logged or returned. */
const sanitizeErrorMessage = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : String(error);
  let message = raw;

  const configuredKey = config.openRouter_api_key;
  if (typeof configuredKey === 'string' && configuredKey.length > 0) {
    message = message.split(configuredKey).join('[redacted]');
  }

  message = message
    .replace(/\bBearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-or-[A-Za-z0-9_-]+/gi, '[redacted-api-key]')
    .replace(/\b(api[_-]?key|token)\s*[=:]\s*[^\s,;"']+/gi, '$1=[redacted]');

  return message.slice(0, 500);
};

const readErrorStatus = (error: unknown): number | undefined => {
  if (!isRecord(error)) return undefined;

  const direct = error.status ?? error.statusCode;
  if (typeof direct === 'number') return direct;

  if (isRecord(error.response)) {
    const nested = error.response.status ?? error.response.statusCode;
    if (typeof nested === 'number') return nested;
  }

  return undefined;
};

const isTransientError = (error: unknown): boolean => {
  const status = readErrorStatus(error);
  if (status !== undefined) {
    return status === 429 || status >= 500;
  }

  const name = error instanceof Error ? error.name : '';
  if (
    name === 'TypeError' ||
    name === 'FetchError' ||
    name === 'AbortError' ||
    name === 'APIConnectionError' ||
    name === 'APIConnectionTimeoutError' ||
    name === 'APITimeoutError'
  ) {
    return true;
  }

  const message = sanitizeErrorMessage(error).toLowerCase();
  return (
    message.includes('fetch failed') ||
    message.includes('network') ||
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('econnreset') ||
    message.includes('econnrefused') ||
    message.includes('etimedout') ||
    message.includes('socket hang up') ||
    message.includes('rate limit')
  );
};

const withTransientRetry = async <T>(operation: () => Promise<T>): Promise<T> => {
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isTransientError(error) || attempt === MAX_REQUEST_ATTEMPTS) break;
      await sleep(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
    }
  }

  throw new Error(`openRouter request failed: ${sanitizeErrorMessage(lastError)}`);
};

// Comma-separated fallbacks are a single env value; keep empty entries out.
const fallbackChatModels = (config.openRouter_fallback_chat_models ?? '')
  .split(',')
  .map(model => model.trim())
  .filter(Boolean);

const chatModels = [config.openRouter_chat_model, ...fallbackChatModels].filter(
  (model): model is string => typeof model === 'string' && model.trim().length > 0,
);

const openRouterChatModel = new ChatOpenAI({
  model: config.openRouter_chat_model,
  apiKey: config.openRouter_api_key,
  temperature: 0.2,

  modelKwargs: {
    models: chatModels,
  },

  configuration: {
    baseURL: OPENROUTER_BASE_URL,
    defaultHeaders: {
      "HTTP-Referer": config.app_url ?? "http://localhost:3000",
      "X-Title": "Unicore"
    }
  }
});

export const chatModal = RunnableLambda.from(
  async (input: BaseLanguageModelInput, option) =>
    withTransientRetry(() => openRouterChatModel.invoke(input, option)),
);

type TOpenRouterEmbeddingResponse = {
  data?: { embedding?: unknown; index?: unknown }[];
};

class OpenRouterEmbeddings extends Embeddings {
  private readonly model: string;
  private readonly apiKey: string;

  constructor(model: string, apiKey: string, params: EmbeddingsParams = {}) {
    // Retrying is handled explicitly below so 401/400 are never retried.
    super({ ...params, maxRetries: 0 });
    this.model = model;
    this.apiKey = apiKey;
  }

  private async embed(input: string[]): Promise<number[][]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EMBEDDING_TIMEOUT_MS);

    try {
      const response = await fetch(`${OPENROUTER_BASE_URL}/embeddings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          input,
          encoding_format: 'float',
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`openRouter embeddings failed with status ${response.status}`);
      }

      const result = (await response.json()) as TOpenRouterEmbeddingResponse;
      if (!Array.isArray(result.data)) {
        throw new Error('openRouter embeddings response is invalid');
      }

      return result.data
        .slice()
        .sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0))
        .map(item => {
          if (!Array.isArray(item.embedding)) {
            throw new Error('openRouter embeddings response is invalid');
          }
          return item.embedding as number[];
        });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error('openRouter embeddings request timed out');
      }
      throw new Error(
        `openRouter embeddings request failed: ${sanitizeErrorMessage(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async embedDocuments(documents: string[]): Promise<number[][]> {
    return withTransientRetry(() => this.embed(documents));
  }

  async embedQuery(document: string): Promise<number[]> {
    const [vector] = await withTransientRetry(() => this.embed([document]));
    if (!vector) {
      throw new Error('openRouter embeddings response is invalid');
    }
    return vector;
  }
}

export const embeddings = new OpenRouterEmbeddings(
  config.openRouter_embedding_chat_model,
  config.openRouter_api_key,
);
