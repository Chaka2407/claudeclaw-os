import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AgentError } from './errors.js';

// Mock the SDK query function before importing agent
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
}));

vi.mock('./env.js', () => ({
  readEnvFile: vi.fn(() => ({})),
}));

vi.mock('./config.js', () => ({
  AGENT_MAX_TURNS: 30,
  DEFAULT_TIMEZONE: 'America/New_York',
  EXFILTRATION_GUARD_ENABLED: true,
  PROTECTED_ENV_VARS: ['GOOGLE_API_KEY'],
  PROJECT_ROOT: '/tmp/test',
  agentCwd: undefined,
  agentSystemPrompt: undefined,
  ENABLE_ACP: true,
  DEFAULT_CLAUDE_MODEL: 'claude-opus-4-8',
  CLAUDE_MODEL_OPUS: 'claude-opus-4-8',
  CLAUDE_MODEL_SONNET: 'claude-sonnet-4-6',
  CLAUDE_MODEL_HAIKU: 'claude-haiku-4-5',
}));

vi.mock('./logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { runAgent, runAgentWithRetry, withCurrentTime } from './agent.js';
import { readEnvFile } from './env.js';
import { query } from '@anthropic-ai/claude-agent-sdk';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockQuery = query as any;
const noop = () => {};
const claudeProvider = { type: 'claude' as const };

/**
 * Create a mock async iterable that yields events then closes.
 */
function mockQueryEvents(events: Array<Record<string, unknown>>) {
  return async function* () {
    for (const ev of events) {
      yield ev;
    }
  };
}

function resultEvent(text: string) {
  return {
    type: 'result',
    result: text,
    subtype: 'result',
    usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 500 },
    total_cost_usd: 0.01,
  };
}

describe('withCurrentTime', () => {
  it('uses the local date, not the UTC date, late at night', () => {
    const out = withCurrentTime('anything tomorrow?', new Date('2026-12-31T04:00:36Z'));
    expect(out).toBe('[Current date and time: Wednesday 2026-12-30 23:00 America/New_York]\n\nanything tomorrow?');
  });

  it('leaves slash commands alone', () => {
    expect(withCurrentTime('/daily')).toBe('/daily');
  });
});

describe('missing saved conversation', () => {
  const missing = () => mockQueryEvents([
    { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: old-1'] },
  ])();

  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('starts a new conversation and answers', async () => {
    mockQuery.mockImplementationOnce(missing).mockImplementationOnce(() => mockQueryEvents([
      { type: 'system', subtype: 'init', session_id: 'new-1' },
      resultEvent('OK'),
    ])());
    const result = await runAgentWithRetry('hi', 'old-1', noop, undefined, undefined, undefined, undefined, undefined, undefined, undefined, claudeProvider);
    expect(result.text).toBe('OK');
    expect(result.newSessionId).toContain('new-1');
    expect(result.startedNewSession).toBe(true);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockQuery.mock.calls[0][0].options.resume).toBe('old-1');
    expect(mockQuery.mock.calls[1][0].options.resume).toBeUndefined();
  });

  it('plain runAgent throws, so /newchat never summarises an empty chat', async () => {
    mockQuery.mockImplementation(missing);
    await expect(runAgent('hi', 'old-1', noop, undefined, undefined, undefined, undefined, undefined, claudeProvider))
      .rejects.toMatchObject({ category: 'session_missing' });
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('hides protected .env values in the reason, even across the length limit', async () => {
    const secret = 'plain-Value_no.pattern-matches-1234567890';
    vi.mocked(readEnvFile).mockImplementation((keys): Record<string, string> => (keys.includes('GOOGLE_API_KEY') ? { GOOGLE_API_KEY: secret } : {}));
    mockQuery.mockImplementation(() => mockQueryEvents([
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [`${'x'.repeat(340)} ${secret} end`] },
    ])());
    const err = await runAgent('hi', undefined, noop, undefined, undefined, undefined, undefined, undefined, claudeProvider).catch((e) => e);
    vi.mocked(readEnvFile).mockImplementation(() => ({}));
    expect(err.recovery.userMessage).toContain('[REDACTED]');
    expect(err.recovery.userMessage).not.toContain('plain-Value');
  });

  it('shows the reason for other failed turns and does not re-run them', async () => {
    mockQuery.mockImplementation(() => mockQueryEvents([
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['service unavailable: tool runner died'] },
    ])());
    await expect(runAgentWithRetry('hi', undefined, noop, undefined, undefined, undefined, undefined, undefined, undefined, undefined, claudeProvider))
      .rejects.toThrow('tool runner died');
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});

describe('runAgentWithRetry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns result on first try when no error', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockQuery.mockReturnValue(mockQueryEvents([
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      resultEvent('Hello!'),
    ])() as any);

    const result = await runAgentWithRetry('hi', undefined, noop, undefined, undefined, undefined, undefined, undefined, undefined, undefined, claudeProvider);
    expect(result.text).toBe('Hello!');
    expect(result.startedNewSession).toBeUndefined();
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('retries on retryable error and succeeds on second attempt', async () => {
    const retryableError = new AgentError('rate_limit', {
      shouldRetry: true,
      shouldNewChat: false,
      shouldSwitchModel: false,
      retryAfterMs: 100,
      userMessage: 'Rate limited. Retrying in 30s...',
    });

    let callCount = 0;
    mockQuery.mockImplementation(() => {
      callCount++;
      if (callCount === 1) throw retryableError;
      return mockQueryEvents([
        { type: 'system', subtype: 'init', session_id: 'sess-1' },
        resultEvent('Recovered!'),
      ])();
    });

    const onRetry = vi.fn();
    const result = await runAgentWithRetry(
      'hi', undefined, noop, undefined, undefined, undefined, undefined, onRetry, undefined, undefined, claudeProvider,
    );

    expect(result.text).toBe('Recovered!');
    expect(callCount).toBe(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith(1, expect.objectContaining({ category: 'rate_limit' }));
  }, 15000);

  it('does not retry non-retryable errors', async () => {
    const authError = new AgentError('auth', {
      shouldRetry: false,
      shouldNewChat: false,
      shouldSwitchModel: false,
      retryAfterMs: 0,
      userMessage: 'Auth failed',
    });

    mockQuery.mockImplementation(() => { throw authError; });

    await expect(runAgentWithRetry('hi', undefined, noop, undefined, undefined, undefined, undefined, undefined, undefined, undefined, claudeProvider)).rejects.toThrow(AgentError);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('gives up after max retries', async () => {
    const retryableError = new AgentError('subprocess_crash', {
      shouldRetry: true,
      shouldNewChat: false,
      shouldSwitchModel: false,
      retryAfterMs: 100,
      userMessage: 'Subprocess crashed',
    });

    mockQuery.mockImplementation(() => { throw retryableError; });

    const onRetry = vi.fn();
    await expect(
      runAgentWithRetry('hi', undefined, noop, undefined, undefined, undefined, undefined, onRetry, undefined, undefined, claudeProvider),
    ).rejects.toThrow(AgentError);

    // 1 initial + 2 retries = 3 total calls
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  }, 30000);

  it('returns aborted result when abort controller is pre-aborted', async () => {
    const abortCtrl = new AbortController();
    abortCtrl.abort();

    // The SDK returns {aborted: true} when pre-aborted, runAgent returns it directly
    mockQuery.mockReturnValue(mockQueryEvents([
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      resultEvent('partial'),
    ])() as any);

    // When abort is signalled before query, runAgent catches and returns aborted
    // We mock this by having query throw the abort-detected error
    mockQuery.mockImplementation(() => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });

    const result = await runAgentWithRetry(
      'hi', undefined, noop, undefined, undefined, abortCtrl, undefined, undefined, undefined, undefined, claudeProvider,
    );
    expect(result.aborted).toBe(true);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('non-AgentError exceptions are classified then thrown', async () => {
    // The SDK throws a TypeError. runAgent wraps it via classifyError into an AgentError.
    mockQuery.mockImplementation(() => { throw new TypeError('unexpected'); });

    await expect(
      runAgentWithRetry('hi', undefined, noop, undefined, undefined, undefined, undefined, undefined, undefined, undefined, claudeProvider),
    ).rejects.toThrow(AgentError);
    // classifyError wraps TypeError into AgentError('unknown') which is not retryable
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('uses fallback model on shouldSwitchModel errors', async () => {
    const overloadedError = new AgentError('overloaded', {
      shouldRetry: true,
      shouldNewChat: false,
      shouldSwitchModel: true,
      retryAfterMs: 100,
      userMessage: 'Overloaded',
    });

    let callCount = 0;
    const capturedModels: (string | undefined)[] = [];
    mockQuery.mockImplementation((opts: unknown) => {
      callCount++;
      const options = (opts as Record<string, unknown>)?.options as Record<string, unknown> | undefined;
      capturedModels.push(options?.model as string | undefined);
      if (callCount === 1) throw overloadedError;
      return mockQueryEvents([
        { type: 'system', subtype: 'init', session_id: 'sess-1' },
        resultEvent('Fallback worked'),
      ])();
    });

    const result = await runAgentWithRetry(
      'hi', undefined, noop, undefined,
      'claude-opus-4-6', undefined, undefined, undefined,
      ['claude-sonnet-4-6', 'claude-haiku-4-5'], undefined, claudeProvider,
    );

    expect(result.text).toBe('Fallback worked');
    expect(capturedModels[0]).toBe('claude-opus-4-6');
    expect(capturedModels[1]).toBe('claude-sonnet-4-6');
  }, 15000);
});
