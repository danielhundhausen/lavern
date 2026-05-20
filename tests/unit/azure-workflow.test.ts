import { describe, expect, it, vi } from 'vitest';
import type { RouterClassification } from '../../src/types/index.js';
import type { WorkflowTemplate } from '../../src/types/workflow.js';

const { azureOpenAIChatMock, assembleAzureDocumentMock } = vi.hoisted(() => ({
  azureOpenAIChatMock: vi.fn(),
  assembleAzureDocumentMock: vi.fn(),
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
    inputCostPerMillion: 0,
    outputCostPerMillion: 0,
  }),
}));

vi.mock('../../src/providers/azure-assembler.js', () => ({
  assembleAzureDocument: assembleAzureDocumentMock,
}));

describe('runAzureWorkflow', () => {
  it('passes OpenAI-compatible tools through the Azure chat loop', async () => {
    azureOpenAIChatMock.mockReset();
    assembleAzureDocumentMock.mockReset();
    assembleAzureDocumentMock.mockResolvedValue('# Deliverable\n\nComplete.');
    azureOpenAIChatMock
      .mockResolvedValueOnce({
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'get_current_step', arguments: '{}' },
          }],
        },
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        finishReason: 'tool_calls',
        model: 'gpt-4.1',
        cost: 0,
      })
      .mockResolvedValueOnce({
        message: { role: 'assistant', content: 'Workflow complete.' },
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        finishReason: 'stop',
        model: 'gpt-4.1',
        cost: 0,
      });

    const { SessionState } = await import('../../src/session/session-state.js');
    const { runAzureWorkflow } = await import('../../src/providers/azure-executor.js');
    const session = new SessionState();
    const template: WorkflowTemplate = {
      id: 'legal-design',
      name: 'Legal Design',
      description: 'Test workflow',
      steps: ['intake'],
      stepDefinitions: {
        intake: {
          name: 'intake',
          description: 'Intake',
          preconditions: [],
        },
      },
      availableTools: [],
      requiredAgents: [],
      orchestratorPrompt: 'Run the workflow.',
    };
    const classification: RouterClassification = {
      requestType: 'contract_review',
      selectedWorkflow: 'legal-design',
      complexity: 'low',
      riskLevel: 'low',
      selectedSpecialists: [],
      requiresDebate: false,
      requiresEthicsFirst: false,
      requiresConsistencyCheck: false,
      reasoning: 'test',
    };

    await runAzureWorkflow(
      { type: 'contract_review', requestText: 'Review this.' },
      template,
      classification,
      session,
      { maxTurns: 2 },
    );

    const firstCall = azureOpenAIChatMock.mock.calls[0][0];
    expect(firstCall.tools.some((tool: { function: { name: string } }) => tool.function.name === 'get_current_step')).toBe(true);

    const secondCallMessages = azureOpenAIChatMock.mock.calls[1][0].messages;
    expect(secondCallMessages).toContainEqual(expect.objectContaining({
      role: 'tool',
      tool_call_id: 'call_1',
    }));
    const toolMessage = secondCallMessages.find((message: { role?: string }) => message.role === 'tool');
    expect(String(toolMessage.content)).toContain('Current Step');
    expect(session.finalOutput).toContain('Workflow complete.');
    expect(session.assembledDocument).toContain('Deliverable');
  });
});
