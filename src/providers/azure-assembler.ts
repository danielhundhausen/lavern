import { getAssemblySystemPrompt, buildAssemblyContext } from '../assembly/assembly-prompts.js';
import { validateDeliverable } from '../assembly/validate-deliverable.js';
import { stripProcessText } from '../assembly/document-assembler.js';
import { eventTimestamp } from '../events/event-bus.js';
import { azureOpenAIChat, getAzureOpenAIConfig } from './azure-openai.js';
import type { SessionState } from '../session/session-state.js';
import type { LegalRequest } from '../types/index.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('AZURE-ASSEMBLY');
const MAX_ASSEMBLY_ATTEMPTS = 3;

const RETRY_ADDENDUM_2 = `

## CRITICAL - YOUR PREVIOUS OUTPUT WAS REJECTED

Rejection reason: {{REASON}}

RULES (violations will cause rejection):
1. Your FIRST character MUST be "#" (a markdown heading).
2. Do NOT include ANY text like "I'll", "Let me", "Here is", "Based on", etc.
3. The output must be the COMPLETE document - not a summary, not a plan, not commentary.
4. The output must have clear section structure with multiple markdown headings.
5. ONLY output the deliverable. Nothing else.`;

const RETRY_ADDENDUM_3 = `

## FINAL ATTEMPT - YOU HAVE FAILED TWICE

Previous rejection reasons: {{REASONS}}

Produce the FULL, SUBSTANTIVE document now. Start with a markdown heading and include no preamble.`;

async function azureQualityGate(
  assembledText: string,
  session: SessionState,
  request?: LegalRequest,
): Promise<{ pass: boolean; critique?: string; cost: number }> {
  try {
    const azure = getAzureOpenAIConfig();
    const requestSummary = request?.requestText
      ?? session.matterRecord?.title
      ?? 'General legal analysis';
    const docNames = session.documents.map(d => d.name).join(', ');
    const docExcerpt = assembledText.length > 6000
      ? assembledText.substring(0, 6000) + '\n\n[... document continues ...]'
      : assembledText;

    const prompt = `You are a quality gate for a legal document assembly system.

## What the client requested
Request: ${requestSummary}
Documents provided: ${docNames || 'None specified'}
Workflow type: ${session.workflowTemplateId ?? 'unknown'}

## The assembled document (excerpt)
${docExcerpt}

Respond with EXACTLY one of these two formats:
PASS
FAIL: [one sentence explaining why]`;

    const result = await azureOpenAIChat({
      model: azure.routerDeployment,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.1,
      maxTokens: 200,
    });

    const responseText = (result.message.content ?? '').trim();
    if (responseText.startsWith('PASS')) {
      return { pass: true, cost: result.cost };
    }
    const critique = responseText.startsWith('FAIL:')
      ? responseText.substring(5).trim()
      : responseText.startsWith('FAIL')
        ? responseText.substring(4).replace(/^[\s:-]+/, '').trim() || 'Document did not meet quality standards'
        : 'Quality gate returned ambiguous result: ' + responseText.substring(0, 200);
    return { pass: false, critique, cost: result.cost };
  } catch (error) {
    logger.error('Quality gate error (allowing document through)', { error });
    return { pass: true, cost: 0 };
  }
}

export async function assembleAzureDocument(
  session: SessionState,
  request?: LegalRequest,
): Promise<string> {
  const requestType = request?.type === 'legal_question' ? 'counsel_extraction'
    : request?.type
    ?? (session.workflowTemplateId === 'roundtable' ? 'document_redesign'
      : session.workflowTemplateId === 'review' ? 'contract_review'
      : session.workflowTemplateId === 'adversarial' ? 'legal_research'
      : session.workflowTemplateId === 'counsel' ? 'counsel_extraction'
      : 'general');

  const systemPrompt = getAssemblySystemPrompt(requestType);
  const baseContext = buildAssemblyContext(session, request);
  const azure = getAzureOpenAIConfig();

  session.events.emitEvent({
    type: 'tool_used',
    tool: 'document_assembly_start',
    agent: 'document-assembler',
    timestamp: eventTimestamp(),
  });

  let totalAssemblyCost = 0;
  const rejectionReasons: string[] = [];

  for (let attempt = 1; attempt <= MAX_ASSEMBLY_ATTEMPTS; attempt++) {
    try {
      let assemblyContext = baseContext;
      if (attempt === 2 && rejectionReasons.length > 0) {
        assemblyContext += RETRY_ADDENDUM_2.replace('{{REASON}}', rejectionReasons[0]);
      } else if (attempt === 3) {
        assemblyContext += RETRY_ADDENDUM_3.replace('{{REASONS}}', rejectionReasons.join('; '));
      }

      const result = await azureOpenAIChat({
        model: azure.assemblyDeployment,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: assemblyContext },
        ],
        temperature: 0.1,
        maxTokens: 16384,
      });

      let assembledText = (result.message.content ?? '').trim();
      totalAssemblyCost += result.cost;
      if (result.cost > 0) session.updateCost(session.accumulatedCost + result.cost);

      assembledText = stripProcessText(assembledText);
      const validation = validateDeliverable(assembledText);
      if (!validation.valid) {
        rejectionReasons.push(`structural: ${validation.reason ?? 'unknown'}`);
        if (attempt < MAX_ASSEMBLY_ATTEMPTS) emitRetry(session);
        continue;
      }

      const qualityGate = await azureQualityGate(assembledText, session, request);
      totalAssemblyCost += qualityGate.cost;
      if (qualityGate.cost > 0) session.updateCost(session.accumulatedCost + qualityGate.cost);

      if (qualityGate.pass) {
        emitAssemblyComplete(session, totalAssemblyCost);
        return assembledText;
      }

      rejectionReasons.push(`quality_gate: ${qualityGate.critique ?? 'Document did not pass quality review'}`);
      if (attempt < MAX_ASSEMBLY_ATTEMPTS) emitRetry(session);
    } catch (error) {
      rejectionReasons.push(`api_error: ${error instanceof Error ? error.message : String(error)}`);
      session.events.emitEvent({
        type: 'error',
        message: `Document assembly attempt ${attempt} failed: ${error instanceof Error ? error.message : String(error)}`,
        source: 'document-assembler',
        timestamp: eventTimestamp(),
      });
      if (attempt >= MAX_ASSEMBLY_ATTEMPTS) break;
    }
  }

  session.events.emitEvent({
    type: 'error',
    message: `Document assembly failed after ${MAX_ASSEMBLY_ATTEMPTS} attempts (Azure OpenAI).`,
    source: 'document-assembler',
    timestamp: eventTimestamp(),
  });
  emitAssemblyComplete(session, totalAssemblyCost);
  return '';
}

function emitRetry(session: SessionState): void {
  session.events.emitEvent({
    type: 'tool_used',
    tool: 'document_assembly_retry',
    agent: 'document-assembler',
    timestamp: eventTimestamp(),
  });
}

function emitAssemblyComplete(session: SessionState, totalCost: number): void {
  session.events.emitEvent({
    type: 'tool_used',
    tool: 'document_assembly_complete',
    agent: 'document-assembler',
    timestamp: eventTimestamp(),
  });
  if (totalCost > 0) {
    session.events.emitEvent({
      type: 'cost_update',
      totalUsd: session.accumulatedCost,
      budgetUsd: session.budgetUsd,
      timestamp: eventTimestamp(),
    });
  }
}
