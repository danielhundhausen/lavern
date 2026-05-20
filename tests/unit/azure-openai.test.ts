import { describe, it, expect } from 'vitest';
import {
  estimateAzureOpenAICost,
  normalizeAzureOpenAIConfig,
} from '../../src/providers/azure-openai.js';
import type { AzureOpenAIConfig } from '../../src/providers/types.js';

function makeConfig(overrides: Partial<AzureOpenAIConfig> = {}): AzureOpenAIConfig {
  return {
    apiKey: 'test-key',
    endpoint: 'https://example.openai.azure.com',
    apiVersion: '2025-01-01-preview',
    defaultDeployment: 'gpt-4.1',
    routerDeployment: '',
    assemblyDeployment: '',
    inputCostPerMillion: 0,
    outputCostPerMillion: 0,
    ...overrides,
  };
}

describe('normalizeAzureOpenAIConfig', () => {
  it('keeps explicit endpoint, api version, and deployments', () => {
    const normalized = normalizeAzureOpenAIConfig(makeConfig({
      endpoint: 'https://example.openai.azure.com/',
      routerDeployment: 'gpt-4.1-mini',
      assemblyDeployment: 'gpt-4.1',
    }));

    expect(normalized.endpoint).toBe('https://example.openai.azure.com');
    expect(normalized.apiVersion).toBe('2025-01-01-preview');
    expect(normalized.defaultDeployment).toBe('gpt-4.1');
    expect(normalized.routerDeployment).toBe('gpt-4.1-mini');
    expect(normalized.assemblyDeployment).toBe('gpt-4.1');
  });

  it('extracts deployment and api version from a copied chat-completions URL', () => {
    const normalized = normalizeAzureOpenAIConfig(makeConfig({
      endpoint: 'https://example.openai.azure.com/openai/deployments/gpt-4.1/chat/completions?api-version=2025-04-01-preview',
      apiVersion: '',
      defaultDeployment: '',
    }));

    expect(normalized.endpoint).toBe('https://example.openai.azure.com');
    expect(normalized.apiVersion).toBe('2025-04-01-preview');
    expect(normalized.defaultDeployment).toBe('gpt-4.1');
    expect(normalized.routerDeployment).toBe('gpt-4.1');
    expect(normalized.assemblyDeployment).toBe('gpt-4.1');
  });

  it('lets explicit deployment and api version override copied URL values', () => {
    const normalized = normalizeAzureOpenAIConfig(makeConfig({
      endpoint: 'https://example.openai.azure.com/openai/deployments/copied/chat/completions?api-version=2025-04-01-preview',
      apiVersion: '2025-06-01',
      defaultDeployment: 'explicit',
    }));

    expect(normalized.apiVersion).toBe('2025-06-01');
    expect(normalized.defaultDeployment).toBe('explicit');
  });
});

describe('estimateAzureOpenAICost', () => {
  it('defaults to zero pricing', () => {
    expect(estimateAzureOpenAICost(1_000_000, 1_000_000, { input: 0, output: 0 })).toBe(0);
  });

  it('uses configured pricing per million tokens', () => {
    const cost = estimateAzureOpenAICost(1000, 500, { input: 2, output: 8 });
    expect(cost).toBeCloseTo(0.002 + 0.004, 6);
  });
});
