/**
 * Azure OpenAI Executor - OpenAI-compatible workflow runner.
 *
 * Mirrors the Mistral/local single-orchestrator architecture: one chat
 * completion loop, the shared MCP tool registry, and Azure deployment names
 * as models.
 */

import { buildShemTools } from '../mcp/server.js';
import { agentProfiles } from '../agents/profiles.js';
import { getOrchestratorForWorkflow } from '../workflows/orchestrator-mapping.js';
import { eventTimestamp } from '../events/event-bus.js';
import { handleSessionError } from '../utils/error-recovery.js';
import { config } from '../config.js';
import { azureOpenAIChat, getAzureOpenAIConfig } from './azure-openai.js';
import { buildToolRegistry } from './tool-converter.js';
import { assembleAzureDocument } from './azure-assembler.js';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import type { SessionState } from '../session/session-state.js';
import type { LegalRequest, RouterClassification } from '../types/index.js';
import type { WorkflowTemplate } from '../types/workflow.js';
import type { SchemOptions } from '../orchestrator.js';
import type OpenAI from 'openai';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('AZURE-WORKFLOW');
const MAX_FINAL_OUTPUT_BYTES = 500_000;

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

export async function runAzureWorkflow(
  request: LegalRequest,
  template: WorkflowTemplate,
  classification: RouterClassification,
  session: SessionState,
  options: SchemOptions = {},
): Promise<SessionState> {
  const {
    maxBudgetUsd = config.defaultBudgetUsd,
    maxTurns = config.genericMaxTurns,
    logLevel = config.logLevel,
  } = options;

  const azure = getAzureOpenAIConfig();
  const model = azure.defaultDeployment;

  session.budgetUsd = maxBudgetUsd;
  session.workflowTemplateId = template.id;
  session.legalRequest = request;

  session.events.emitEvent({
    type: 'session_start',
    sessionId: session.id,
    document: request.documentPath ?? request.requestText ?? '(no document)',
    timestamp: eventTimestamp(),
  });

  logger.info('Starting Azure OpenAI workflow', {
    sessionId: session.id,
    workflow: `${template.id} (${template.name})`,
    requestType: classification.requestType,
    budget: maxBudgetUsd.toFixed(2),
    model,
    specialists: classification.selectedSpecialists.join(', '),
  });

  const soulText = session.soul
    ?? (() => {
      try {
        const soulPath = join(options.cwd ?? process.cwd(), 'SOUL.md');
        if (existsSync(soulPath)) return readFileSync(soulPath, 'utf-8').trim();
      } catch { /* non-fatal */ }
      return '';
    })();
  const soulPrefix = soulText ? `\n## Client's Firm Personality\n${soulText}\n\n` : '';

  const orchestratorRole = template.orchestratorArchetype
    ?? getOrchestratorForWorkflow(template.id);
  const orchestratorProfile = orchestratorRole ? agentProfiles[orchestratorRole] : undefined;
  const personalityPrefix = orchestratorProfile
    ? `\n## Your Orchestrator Personality\nYou are "${orchestratorProfile.displayName}" - ${orchestratorProfile.tagline}\nWork style: ${orchestratorProfile.personality.workStyle}\n\n`
    : '';

  const systemPrompt = soulPrefix + personalityPrefix + template.orchestratorPrompt +
    `\n\n## Provider Note\nYou are running on Azure OpenAI (${model}). You are a single orchestrator; there are no subagents. Execute all analysis steps yourself using the available tools. Work through each workflow step methodically.`;

  const userPrompt = buildPromptFromRequest(request, template, classification, session);
  const toolRegistry = buildToolRegistry(buildShemTools(session, template));
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  let turns = 0;
  let totalCost = 0;

  try {
    while (turns < maxTurns) {
      if (session.isHalted()) break;
      if (totalCost >= maxBudgetUsd) break;

      const result = await azureOpenAIChat({
        model,
        messages,
        tools: toolRegistry.definitions,
        toolChoice: 'auto',
        temperature: 0.1,
        maxTokens: 8192,
      });

      turns++;
      totalCost += result.cost;
      session.updateCost(totalCost);

      const msg = result.message;
      if (msg.content) {
        session.events.emitEvent({
          type: 'tool_used',
          tool: 'orchestrator_output',
          agent: 'orchestrator',
          timestamp: eventTimestamp(),
        });
        if (session.finalOutput.length < MAX_FINAL_OUTPUT_BYTES) {
          session.finalOutput += msg.content;
        }
        if (logLevel === 'debug') {
          process.stdout.write(msg.content);
          process.stdout.write('\n');
        }
      }

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        messages.push(msg);
        break;
      }

      messages.push(msg);
      for (const toolCall of msg.tool_calls) {
        if (toolCall.type !== 'function') continue;
        const toolName = toolCall.function.name;
        let toolArgs: Record<string, unknown>;
        try {
          toolArgs = JSON.parse(toolCall.function.arguments);
        } catch {
          toolArgs = {};
        }

        session.events.emitEvent({
          type: 'tool_used',
          tool: toolName,
          agent: 'orchestrator',
          timestamp: eventTimestamp(),
        });

        const toolResult = await toolRegistry.callTool(toolName, toolArgs);
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: toolResult,
        });

        session.events.emitEvent({
          type: 'cost_update',
          totalUsd: totalCost,
          budgetUsd: maxBudgetUsd,
          timestamp: eventTimestamp(),
        });

        if (session.isHalted()) break;
      }
    }
  } catch (error) {
    const sessionError = handleSessionError(session, error);
    logger.error('Workflow error', { workflow: template.id, step: sessionError.step, error: sessionError.cause });
    session.events.emitEvent({
      type: 'session_end',
      sessionId: session.id,
      totalCost,
      duration: 0,
      timestamp: eventTimestamp(),
    });
    throw error;
  }

  try {
    session.assembledDocument = await assembleAzureDocument(session, request);
    if (!session.assembledDocument) {
      session.events.emitEvent({
        type: 'error',
        message: 'Document assembly could not produce a deliverable. You can retry from the delivery view.',
        source: 'document-assembler',
        timestamp: eventTimestamp(),
      });
    }
  } catch (assemblyError) {
    logger.error('Document assembly failed (non-fatal)', { error: assemblyError });
    session.events.emitEvent({
      type: 'error',
      message: `Document assembly error: ${assemblyError instanceof Error ? assemblyError.message : String(assemblyError)}`,
      source: 'document-assembler',
      timestamp: eventTimestamp(),
    });
  }

  const previousStep = session.workflow.currentStep;
  if (!session.workflow.completedSteps.includes(previousStep)) {
    session.workflow.completedSteps.push(previousStep);
  }
  session.workflow.currentStep = 'delivered';
  session.workflow.lastTransitionAt = new Date().toISOString();
  if (session.genericWorkflow) {
    const gwPrevious = session.genericWorkflow.currentStep;
    if (!session.genericWorkflow.completedSteps.includes(gwPrevious)) {
      session.genericWorkflow.completedSteps.push(gwPrevious);
    }
    session.genericWorkflow.currentStep = 'delivered';
    session.genericWorkflow.lastTransitionAt = new Date().toISOString();
  }
  session.events.emitEvent({
    type: 'workflow_step',
    step: 'delivered',
    previousStep,
    timestamp: eventTimestamp(),
  });
  session.events.emitEvent({
    type: 'session_end',
    sessionId: session.id,
    totalCost,
    duration: 0,
    timestamp: eventTimestamp(),
  });

  return session;
}

function buildPromptFromRequest(
  request: LegalRequest,
  template: WorkflowTemplate,
  classification: RouterClassification,
  session: SessionState,
): string {
  const parts: string[] = [];

  if (request.documentPath) parts.push(`Analyze the document at: ${request.documentPath}`);
  if (request.requestText) parts.push(`Request: ${request.requestText}`);

  if (request.context) {
    const ctx = request.context;
    const contextParts: string[] = [];
    if (ctx.moment) contextParts.push(`**Moment**: ${ctx.moment}`);
    if (ctx.audience) contextParts.push(`**Audience**: ${ctx.audience}`);
    if (ctx.jurisdiction) contextParts.push(`**Jurisdiction**: ${ctx.jurisdiction}`);
    if (ctx.documentType) contextParts.push(`**Document Type**: ${ctx.documentType}`);
    if (ctx.focus) contextParts.push(`**Focus Area**: ${ctx.focus}`);
    if (contextParts.length > 0) {
      parts.push(`\nContext:\n${contextParts.map(c => `- ${c}`).join('\n')}`);
    }
  }

  if (session.documents.length > 0) {
    const perDocBudget = 50_000;
    const totalBudget = 110_000;
    let remaining = totalBudget;
    parts.push('\nUPLOADED DOCUMENTS - full text included below');
    parts.push(`${session.documents.length} document(s) attached. Read them directly. Cite clause numbers and quote text.\n`);
    for (let i = 0; i < session.documents.length; i++) {
      const doc = session.documents[i];
      const docBudget = Math.min(perDocBudget, remaining);
      if (docBudget <= 0) {
        parts.push(`### Document ${i + 1}: ${doc.name} - [skipped: budget exceeded]`);
        continue;
      }
      const headings = doc.sections.slice(0, 10).map(s => s.heading).join(', ');
      parts.push(`### Document ${i + 1}: ${doc.name}`);
      parts.push(`   ${doc.pageCount} pages, ${doc.wordCount.toLocaleString()} words${headings ? `, sections: ${headings}` : ''}`);
      const text = doc.fullText ?? '';
      if (text.length <= docBudget) {
        parts.push('--- BEGIN ' + doc.name + ' ---');
        parts.push(text);
        parts.push('--- END ' + doc.name + ' ---\n');
        remaining -= text.length;
      } else {
        const head = text.slice(0, Math.floor(docBudget * 0.65));
        const tail = text.slice(-Math.floor(docBudget * 0.30));
        parts.push('--- BEGIN ' + doc.name + ' (truncated) ---');
        parts.push(head);
        parts.push('\n[middle truncated to fit context]\n');
        parts.push(tail);
        parts.push('--- END ' + doc.name + ' ---\n');
        remaining -= (head.length + tail.length);
      }
    }
    parts.push('END OF UPLOADED DOCUMENTS\n');
    parts.push('Cite clause numbers and quote verbatim from the text above. Do not paraphrase from memory of standard contract language.\n');
  }

  parts.push(`\nRouter Classification:`);
  parts.push(`- Request Type: ${classification.requestType}`);
  parts.push(`- Complexity: ${classification.complexity}`);
  parts.push(`- Risk Level: ${classification.riskLevel}`);
  parts.push(`- Selected Specialists: ${classification.selectedSpecialists.join(', ')}`);
  if (classification.requiresDebate) parts.push('- Debate rounds required');
  if (classification.requiresEthicsFirst) parts.push('- Ethics-first review required');
  if (classification.requiresConsistencyCheck) parts.push('- Consistency check required');

  parts.push(`\nFollow the ${template.id} workflow. Start by calling \`get_current_step\` to see where you are.`);
  parts.push('Use `advance_step` after completing each step.');
  parts.push(`\nWorkflow Steps (${template.steps.length}):`);
  template.steps.forEach((step, i) => {
    const def = template.stepDefinitions[step];
    const flags: string[] = [];
    if (def?.requiresGateApproval) flags.push('[HUMAN GATE]');
    if (def?.requiresEvaluatorGate) flags.push('[EVALUATOR GATE]');
    parts.push(`${i + 1}. ${step} - ${def?.description ?? ''} ${flags.join(' ')}`);
  });

  return parts.join('\n').trim();
}
