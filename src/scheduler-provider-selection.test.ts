import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConfig } from './provider.js';
import { claimNextMissionTask, completeMissionTask, getDueTasks, logConversationTurn, updateTaskAfterRun } from './db.js';
import { runAgent } from './agent.js';
import { messageQueue } from './message-queue.js';

const state = vi.hoisted(() => ({
  provider: { type: 'codex' as const, model: 'gpt-5.3-codex' },
  dueTasks: [] as Array<{ id: string; prompt: string; schedule: string }>,
  runAgentCalls: [] as unknown[][],
  enqueued: [] as Array<() => Promise<void>>,
}));

vi.mock('./config.js', () => ({
  AGENT_ID: 'main',
  ALLOWED_CHAT_ID: 'chat-1',
  agentMcpAllowlist: ['filesystem'],
  agentDefaultModel: undefined,
  agentProvider: state.provider,
  DEFAULT_TIMEZONE: 'UTC',
  EXFILTRATION_GUARD_ENABLED: true,
  PROTECTED_ENV_VARS: ['CLAUDE_CODE_OAUTH_TOKEN'],
}));

vi.mock('./logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('./env.js', () => ({ readEnvFile: vi.fn(() => ({})) }));

vi.mock('./message-queue.js', () => ({
  messageQueue: {
    enqueue: vi.fn((_chatId: string, fn: () => Promise<void>) => {
      state.enqueued.push(fn);
    }),
  },
}));

vi.mock('./db.js', () => ({
  getDueTasks: vi.fn(() => state.dueTasks),
  getSession: vi.fn(() => undefined),
  logConversationTurn: vi.fn(),
  markTaskRunning: vi.fn(),
  updateTaskAfterRun: vi.fn(),
  resetStuckTasks: vi.fn(() => 0),
  claimNextMissionTask: vi.fn(() => null),
  completeMissionTask: vi.fn(),
  resetStuckMissionTasks: vi.fn(() => 0),
  getMissionTask: vi.fn(() => null),
}));

vi.mock('./bot.js', () => ({
  formatForTelegram: vi.fn((text: string) => text),
  splitMessage: vi.fn((text: string) => [text]),
}));

vi.mock('./active-provider.js', () => ({
  getSelectedProviderConfig: vi.fn(() => state.provider),
}));

vi.mock('./agent.js', () => ({
  runAgent: vi.fn(async (...args: unknown[]) => {
    state.runAgentCalls.push(args);
    return { text: 'done', newSessionId: undefined, usage: null };
  }),
}));

describe('scheduler provider selection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.dueTasks = [{ id: 'cron-1', prompt: 'daily briefing', schedule: '0 8 * * 1-5' }];
    state.runAgentCalls.length = 0;
    state.enqueued.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs cron tasks with the current dashboard-selected provider', async () => {
    const { initScheduler } = await import('./scheduler.js');
    const send = vi.fn(async () => {});
    initScheduler(send, 'main');

    await vi.runOnlyPendingTimersAsync();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(vi.mocked(getDueTasks)).toHaveBeenCalled();
    expect(vi.mocked(messageQueue.enqueue)).toHaveBeenCalled();
    await state.enqueued[0]();
    expect(send).toHaveBeenCalled();
    expect(state.runAgentCalls).toHaveLength(1);
    expect(state.runAgentCalls[0][8]).toEqual({ type: 'codex', model: 'gpt-5.3-codex' } satisfies ProviderConfig);
  });

  it('records failure and alerts when a cron or mission run throws', async () => {
    const { initScheduler } = await import('./scheduler.js');
    vi.mocked(runAgent).mockRejectedValueOnce(new Error('Authentication failed.')).mockRejectedValueOnce(new Error('Authentication failed.'));
    vi.mocked(claimNextMissionTask).mockReturnValueOnce({ id: 'm1', title: 'My mission', prompt: 'x' } as never);
    const send = vi.fn(async (_text: string) => {});
    initScheduler(send, 'main');

    await vi.advanceTimersByTimeAsync(60_000);
    for (const fn of state.enqueued.slice(0, 2)) await fn();

    expect(vi.mocked(updateTaskAfterRun)).toHaveBeenCalledWith('cron-1', expect.any(Number), 'Authentication failed.', 'failed');
    expect(vi.mocked(completeMissionTask)).toHaveBeenCalledWith('m1', null, 'failed', 'Authentication failed.');
    const sent = send.mock.calls.map((c) => c[0]);
    expect(sent.some((t) => t.includes('Task failed: "daily briefing'))).toBe(true);
    expect(sent.some((t) => t.includes('Mission task failed: "My mission"'))).toBe(true);
  });

  it('redacts leaked keys from task output, stored results and error alerts', async () => {
    const { initScheduler } = await import('./scheduler.js');
    const key = 'sk-ant-oat01-' + 'FAKEfake1234'.repeat(6);
    vi.mocked(updateTaskAfterRun).mockClear();
    vi.mocked(completeMissionTask).mockClear();
    vi.mocked(logConversationTurn).mockClear();
    state.dueTasks = [
      { id: 'cron-1', prompt: 'daily briefing', schedule: '0 8 * * 1-5' },
      { id: 'cron-2', prompt: 'other', schedule: '0 8 * * 1-5' },
    ];
    vi.mocked(runAgent)
      .mockResolvedValueOnce({ text: `cron ${key} end`, newSessionId: undefined, usage: null })
      .mockRejectedValueOnce(new Error(`boom ${key}`))
      .mockResolvedValueOnce({ text: `mission ${key} end`, newSessionId: undefined, usage: null });
    vi.mocked(claimNextMissionTask).mockReturnValueOnce({ id: 'm1', title: 'My mission', prompt: 'x' } as never);
    const send = vi.fn(async (_text: string) => {});
    initScheduler(send, 'main');

    await vi.advanceTimersByTimeAsync(60_000);
    for (const fn of state.enqueued.slice(0, 3)) await fn();

    const sent = send.mock.calls.map((c) => c[0]);
    expect(sent).toContain('cron [REDACTED] end');
    expect(sent).toContain('mission [REDACTED] end');
    expect(sent.some((t) => t.includes('boom [REDACTED]'))).toBe(true);
    const stored = JSON.stringify([
      vi.mocked(updateTaskAfterRun).mock.calls,
      vi.mocked(completeMissionTask).mock.calls,
      vi.mocked(logConversationTurn).mock.calls,
      sent,
    ]);
    expect(stored).not.toContain('sk-ant-');
  });
});
