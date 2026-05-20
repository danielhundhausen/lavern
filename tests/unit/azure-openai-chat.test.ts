import { describe, expect, it, vi } from 'vitest';

const { createMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
}));

vi.mock('openai', () => ({
  default: class OpenAI {},
  AzureOpenAI: class AzureOpenAI {
    chat = {
      completions: {
        create: createMock,
      },
    };
  },
}));

vi.mock('../../src/config.js', () => ({
  config: {
    azure: {
      apiKey: 'test-key',
      endpoint: 'https://example.openai.azure.com',
      apiVersion: '2025-04-01-preview',
      defaultDeployment: 'gpt-5.4',
      routerDeployment: 'gpt-5.4',
      assemblyDeployment: 'gpt-5.4',
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
    },
  },
}));

describe('azureOpenAIChat', () => {
  it('uses max_completion_tokens instead of max_tokens', async () => {
    createMock.mockReset();
    createMock.mockResolvedValueOnce({
      choices: [{
        message: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      model: 'gpt-5.4',
    });

    const { azureOpenAIChat } = await import('../../src/providers/azure-openai.js');
    await azureOpenAIChat({
      model: 'gpt-5.4',
      messages: [{ role: 'user', content: 'hello' }],
      maxTokens: 123,
    });

    const request = createMock.mock.calls[0][0];
    expect(request.max_completion_tokens).toBe(123);
    expect(request).not.toHaveProperty('max_tokens');
  });
});
