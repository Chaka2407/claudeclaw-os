import { generateContent, parseJsonResponse } from './gemini.js';
import {
  getUnconsolidatedMemories,
  saveConsolidationAtomic,
  saveConsolidationEmbedding,
} from './db.js';
import { embedText } from './embeddings.js';
import { isEnabled } from './kill-switches.js';
import { logger } from './logger.js';
import { extractViaClaude } from './memory-ingest.js';

interface ConsolidationResult {
  summary: string;
  insight: string;
  connections: Array<{
    from_id: number;
    to_id: number;
    relationship: string;
  }>;
  contradictions?: Array<{
    stale_id: number;
    supersedes_id: number;
    reason: string;
  }>;
}

const CONSOLIDATION_PROMPT = `You are a memory consolidation agent. You find patterns and connections across a user's recent memories.

Given these unconsolidated memories:
{MEMORIES}

Your job:
1. Find cross-cutting patterns, themes, or connections between memories
2. Create a synthesized summary that captures the overall picture
3. Identify one key insight that emerges from these memories together
4. Map connections between specific memories (use their IDs)
5. Check for CONTRADICTIONS: if any memory updates, corrects, or supersedes an earlier one, flag it. IMPORTANT: Compare the created_at timestamps to determine which is newer. The memory with the LATER timestamp is authoritative (it's the correction). Set stale_id to the OLDER memory's ID and supersedes_id to the NEWER memory's ID.

Return JSON:
{
  "summary": "A synthesized view across all source memories",
  "insight": "One key pattern or insight that emerges",
  "connections": [
    {"from_id": N, "to_id": M, "relationship": "description of how they relate"}
  ],
  "contradictions": [
    {"stale_id": N, "supersedes_id": M, "reason": "why the newer one replaces the older"}
  ]
}

If memories are unrelated, still summarize but note they cover different topics. Connections and contradictions arrays can be empty if none exist.`;

// Guard against overlapping consolidation runs (keyed by chatId)
const consolidatingChats = new Set<string>();

// After a failure, wait before trying the same memories again. The caller runs
// every 30 minutes, so a persistent failure would otherwise spend a model call
// and log an error 48 times a day.
const FAILURE_BACKOFF_MS = 6 * 60 * 60 * 1000;
const CONSOLIDATION_TIMEOUT_MS = 60_000;
const retryAfter = new Map<string, number>();

/** Test hook: forget any failure backoff. */
export function _resetConsolidationBackoff(): void {
  retryAfter.clear();
}

/** Selected provider (Claude Haiku) first, Gemini as fallback, as in memory-ingest. */
async function generateConsolidation(prompt: string): Promise<string> {
  try {
    return await extractViaClaude(prompt, CONSOLIDATION_TIMEOUT_MS);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : err },
      'selected-provider consolidation failed; falling back to Gemini',
    );
    return generateContent(prompt);
  }
}

/**
 * Run consolidation for a given chat. Finds patterns across unconsolidated
 * memories and creates synthesis records. Safe to call frequently; it's
 * a no-op if fewer than 2 memories are pending or if already running.
 */
export async function runConsolidation(chatId: string): Promise<void> {
  if (consolidatingChats.has(chatId)) {
    logger.debug({ chatId }, 'Consolidation already running for this chat, skipping');
    return;
  }

  // Paused by the operator: not a failure, so no fallback and no backoff.
  if (!isEnabled('LLM_SPAWN_ENABLED')) return;

  if (Date.now() < (retryAfter.get(chatId) ?? 0)) {
    logger.debug({ chatId }, 'Consolidation failed recently, waiting before retry');
    return;
  }

  consolidatingChats.add(chatId);
  try {
    const memories = getUnconsolidatedMemories(chatId, 20);

    if (memories.length < 2) {
      logger.debug({ count: memories.length }, 'Not enough memories to consolidate');
      return;
    }

    // Format memories for the model
    const memoriesJson = memories.map((m) => ({
      id: m.id,
      summary: m.summary,
      entities: JSON.parse(m.entities),
      topics: JSON.parse(m.topics),
      importance: m.importance,
      created_at: new Date(m.created_at * 1000).toISOString(),
    }));

    const prompt = CONSOLIDATION_PROMPT.replace(
      '{MEMORIES}',
      JSON.stringify(memoriesJson, null, 2),
    );

    const raw = await generateConsolidation(prompt);
    const result = parseJsonResponse<ConsolidationResult>(raw);

    if (!result || !result.summary || !result.insight) {
      logger.warn({ raw: raw.slice(0, 200) }, 'Consolidation produced invalid result');
      retryAfter.set(chatId, Date.now() + FAILURE_BACKOFF_MS);
      return;
    }

    const sourceIds = memories.map((m) => m.id);

    // Build validated connections list
    const validConnections: Array<{ from_id: number; to_id: number; relationship: string }> = [];
    if (result.connections && result.connections.length > 0) {
      for (const conn of result.connections) {
        if (!conn.from_id || !conn.to_id) continue;
        if (!sourceIds.includes(conn.from_id) || !sourceIds.includes(conn.to_id)) continue;
        validConnections.push(conn);
      }
    }

    // Build validated contradictions list with timestamp correction
    const validContradictions: Array<{ stale_id: number; superseded_by: number }> = [];
    if (result.contradictions && result.contradictions.length > 0) {
      for (const contra of result.contradictions) {
        if (!sourceIds.includes(contra.stale_id) || !sourceIds.includes(contra.supersedes_id)) {
          logger.warn(
            { staleId: contra.stale_id, supersededBy: contra.supersedes_id, reason: contra.reason },
            'Contradiction detected but IDs not in current batch, skipping',
          );
          continue;
        }
        const staleMem = memories.find((m) => m.id === contra.stale_id);
        const newMem = memories.find((m) => m.id === contra.supersedes_id);
        let staleId = contra.stale_id;
        let supersededBy = contra.supersedes_id;
        if (staleMem && newMem && staleMem.created_at > newMem.created_at) {
          staleId = contra.supersedes_id;
          supersededBy = contra.stale_id;
          logger.warn(
            { originalStale: contra.stale_id, correctedStale: staleId },
            'Corrected contradiction direction (LLM assigned newer memory as stale)',
          );
        }
        validContradictions.push({ stale_id: staleId, superseded_by: supersededBy });
        logger.info(
          { staleId, supersededBy, reason: contra.reason },
          'Memory superseded (contradiction resolved)',
        );
      }
    }

    // Atomically save consolidation, wire connections, handle contradictions,
    // and mark source memories as consolidated. All or nothing.
    const consolidationId = saveConsolidationAtomic(
      chatId, sourceIds, result.summary, result.insight,
      validConnections, validContradictions,
    );

    // Generate embedding (non-critical, outside transaction)
    try {
      const embeddingText = `${result.summary} ${result.insight}`;
      const embedding = await embedText(embeddingText);
      if (embedding.length > 0) {
        saveConsolidationEmbedding(consolidationId, embedding);
      }
    } catch (embErr) {
      logger.warn({ err: embErr, consolidationId }, 'Failed to embed consolidation');
    }

    logger.info(
      {
        chatId,
        sourceCount: sourceIds.length,
        connections: result.connections?.length ?? 0,
        insight: result.insight.slice(0, 80),
      },
      'Consolidation complete',
    );
  } catch (err) {
    retryAfter.set(chatId, Date.now() + FAILURE_BACKOFF_MS);
    logger.error({ err }, 'Consolidation failed');
  } finally {
    consolidatingChats.delete(chatId);
  }
}
