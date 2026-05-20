import { afterEach, describe, expect, it, vi } from 'vitest';

const { azureOpenAIChatMock } = vi.hoisted(() => ({
  azureOpenAIChatMock: vi.fn(),
}));

vi.mock('../../src/providers/azure-openai.js', () => ({
  azureOpenAIChat: azureOpenAIChatMock,
  getAzureOpenAIConfig: () => ({
    apiKey: 'test-key',
    endpoint: 'https://example.openai.azure.com',
    apiVersion: '2025-04-01-preview',
    defaultDeployment: 'gpt-4.1',
    routerDeployment: 'gpt-4.1-mini',
    assemblyDeployment: 'gpt-4.1',
    inputCostPerMillion: 2,
    outputCostPerMillion: 8,
  }),
}));

describe('crossProviderChat azure routing', () => {
  afterEach(async () => {
    const { config } = await import('../../src/config.js');
    (config as { provider: string }).provider = 'anthropic';
    azureOpenAIChatMock.mockReset();
  });

  it('routes to Azure and normalizes text, usage cost, model, and provider', async () => {
    const { config } = await import('../../src/config.js');
    (config as { provider: string }).provider = 'azure';
    azureOpenAIChatMock.mockResolvedValueOnce({
      message: { role: 'assistant', content: '  Azure answer  ' },
      usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
      finishReason: 'stop',
      model: 'gpt-4.1',
      cost: 0.006,
    });

    const { crossProviderChat } = await import('../../src/providers/cross-provider-chat.js');
    const result = await crossProviderChat({
      system: 'system',
      user: 'hello',
      tier: 'sonnet',
      maxTokens: 100,
      temperature: 0.3,
      timeoutMs: 5000,
    });

    expect(azureOpenAIChatMock).toHaveBeenCalledWith({
      model: 'gpt-4.1',
      messages: [
        { role: 'system', content: 'system' },
        { role: 'user', content: 'hello' },
      ],
      temperature: 0.3,
      maxTokens: 100,
      timeoutMs: 5000,
    });
    expect(result).toEqual({
      text: '  Azure answer  ',
      cost: 0.006,
      model: 'gpt-4.1',
      provider: 'azure',
    });
  });

  it('uses router deployment for haiku tier', async () => {
    const { config } = await import('../../src/config.js');
    (config as { provider: string }).provider = 'azure';
    azureOpenAIChatMock.mockResolvedValueOnce({
      message: { role: 'assistant', content: 'quick' },
      usage: undefined,
      finishReason: 'stop',
      model: 'gpt-4.1-mini',
      cost: 0,
    });

    const { crossProviderChat } = await import('../../src/providers/cross-provider-chat.js');
    await crossProviderChat({
      system: 'system',
      user: 'hello',
      tier: 'haiku',
      maxTokens: 100,
    });

    expect(azureOpenAIChatMock.mock.calls[0][0].model).toBe('gpt-4.1-mini');
  });
});
