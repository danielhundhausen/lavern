/**
 * Azure OpenAI Provider - OpenAI-compatible chat completions on Azure.
 *
 * Azure uses deployment names as runtime identifiers. This wrapper normalizes
 * both explicit env configuration and copied Azure chat-completions URLs into
 * the endpoint + deployment + api-version shape expected by the OpenAI SDK.
 */

import OpenAI, { AzureOpenAI } from 'openai';
import { config } from '../config.js';
import { createLogger } from '../utils/logger.js';
import type { AzureOpenAIConfig } from './types.js';

const logger = createLogger('AZURE-OPENAI');

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 529]);
const MAX_RETRIES = 3;
const MAX_DELAY_MS = 8000;
const DEFAULT_TIMEOUT_MS = 120_000;

export interface NormalizedAzureOpenAIConfig extends AzureOpenAIConfig {
  endpoint: string;
  apiVersion: string;
  defaultDeployment: string;
  routerDeployment: string;
  assemblyDeployment: string;
}

function getErrorStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function isRetryable(error: unknown): boolean {
  const status = getErrorStatus(error);
  if (status && RETRYABLE_STATUS_CODES.has(status)) return true;
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  return (
    msg.includes('rate limit') ||
    msg.includes('overloaded') ||
    msg.includes('timeout') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('socket hang up')
  );
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/**
 * Normalize Azure OpenAI config.
 *
 * Supports both:
 * - endpoint=https://resource.openai.azure.com, deployment/api-version set separately
 * - endpoint=https://resource.openai.azure.com/openai/deployments/name/chat/completions?api-version=...
 */
export function normalizeAzureOpenAIConfig(raw: AzureOpenAIConfig): NormalizedAzureOpenAIConfig {
  let endpoint = raw.endpoint.trim();
  let apiVersion = raw.apiVersion.trim();
  let defaultDeployment = raw.defaultDeployment.trim();

  if (endpoint) {
    try {
      const url = new URL(endpoint);
      const deploymentMatch = url.pathname.match(/\/openai\/deployments\/([^/]+)\/chat\/completions\/?$/);
      if (deploymentMatch) {
        defaultDeployment = defaultDeployment || decodeURIComponent(deploymentMatch[1]);
        apiVersion = apiVersion || url.searchParams.get('api-version') || '';
        endpoint = `${url.protocol}//${url.host}`;
      }
    } catch {
      // Leave validation to client construction/readiness checks.
    }
  }

  endpoint = trimTrailingSlash(endpoint);
  const routerDeployment = raw.routerDeployment.trim() || defaultDeployment;
  const assemblyDeployment = raw.assemblyDeployment.trim() || defaultDeployment;

  return {
    ...raw,
    endpoint,
    apiVersion,
    defaultDeployment,
    routerDeployment,
    assemblyDeployment,
  };
}

// Pricing (per million tokens)

export function estimateAzureOpenAICost(
  inputTokens: number,
  outputTokens: number,
  pricing: { input: number; output: number } = {
    input: config.azure.inputCostPerMillion,
    output: config.azure.outputCostPerMillion,
  },
): number {
  return (inputTokens * pricing.input / 1_000_000) +
         (outputTokens * pricing.output / 1_000_000);
}

// Client Singleton

let _client: AzureOpenAI | null = null;
let _clientKey = '';

export function getAzureOpenAIConfig(): NormalizedAzureOpenAIConfig {
  return normalizeAzureOpenAIConfig(config.azure);
}

export function getAzureOpenAIClient(): AzureOpenAI {
  const azure = getAzureOpenAIConfig();
  const clientKey = `${azure.endpoint}|${azure.apiVersion}|${azure.apiKey.slice(0, 8)}`;

  if (!_client || _clientKey !== clientKey) {
    if (!azure.apiKey) {
      throw new Error(
        'AZURE_OPENAI_API_KEY is required when LAVERN_PROVIDER=azure. ' +
        'Set it in your environment or .env file.',
      );
    }
    if (!azure.endpoint) {
      throw new Error('AZURE_OPENAI_ENDPOINT is required when LAVERN_PROVIDER=azure.');
    }
    if (!azure.apiVersion) {
      throw new Error('AZURE_OPENAI_API_VERSION is required when LAVERN_PROVIDER=azure, unless endpoint includes api-version.');
    }

    _client = new AzureOpenAI({
      apiKey: azure.apiKey,
      endpoint: azure.endpoint,
      apiVersion: azure.apiVersion,
    });
    _clientKey = clientKey;
  }

  return _client;
}

// Types

export interface AzureOpenAIToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface AzureOpenAIChatOptions {
  model: string;
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  tools?: AzureOpenAIToolDefinition[];
  toolChoice?: 'auto' | 'none' | 'required';
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface AzureOpenAIChatResult {
  message: OpenAI.Chat.Completions.ChatCompletionMessage;
  usage: OpenAI.Completions.CompletionUsage | undefined;
  finishReason: string | null;
  model: string;
  cost: number;
}

// Chat Completion

export async function azureOpenAIChat(options: AzureOpenAIChatOptions): Promise<AzureOpenAIChatResult> {
  if (!options.model) {
    throw new Error('Azure OpenAI deployment name is required.');
  }
  const client = getAzureOpenAIClient();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const request: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
    model: options.model,
    messages: options.messages,
    tools: options.tools as OpenAI.Chat.Completions.ChatCompletionTool[] | undefined,
    tool_choice: options.toolChoice ?? (options.tools ? 'auto' : undefined),
    temperature: options.temperature ?? 0.1,
    max_completion_tokens: options.maxTokens ?? 8192,
  };

  let lastError: unknown;
  let response: OpenAI.Chat.Completions.ChatCompletion | undefined;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      response = await client.chat.completions.create(request, { signal: controller.signal });
      break;
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt >= MAX_RETRIES) {
        throw error;
      }
      const delay = Math.min(1000 * Math.pow(2, attempt), MAX_DELAY_MS);
      const status = getErrorStatus(error);
      const reason = status ? `API ${status}` : (error instanceof Error ? error.message : 'unknown');
      logger.warn('azureOpenAIChat failed, retrying', { reason, delayMs: delay, attempt: attempt + 1, maxRetries: MAX_RETRIES });
      await new Promise(resolve => setTimeout(resolve, delay));
    } finally {
      clearTimeout(timer);
    }
  }

  if (!response) {
    throw lastError ?? new Error('Azure OpenAI request failed without a response.');
  }

  if (!response.choices || response.choices.length === 0) {
    throw new Error('Azure OpenAI returned no choices - response may have been filtered or empty.');
  }

  const choice = response.choices[0];
  const usage = response.usage;
  const cost = estimateAzureOpenAICost(
    usage?.prompt_tokens ?? 0,
    usage?.completion_tokens ?? 0,
  );

  return {
    message: choice.message,
    usage,
    finishReason: choice.finish_reason,
    model: response.model || options.model,
    cost,
  };
}
