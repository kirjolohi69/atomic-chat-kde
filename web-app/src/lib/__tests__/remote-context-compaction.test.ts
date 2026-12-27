import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LanguageModel } from 'ai'

const generateTextMock = vi.hoisted(() => vi.fn())
vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ai')>()
  return {
    ...actual,
    generateText: generateTextMock,
  }
})

import {
  chooseCompactionKeepFrom,
  compactRemoteContext,
  formatCompactionTranscript,
  isCoreCompactionProvider,
  stripReasoningTags,
} from '../remote-context-compaction'
import type { ContextChatMessage } from '../core-context-contract'

describe('remote-context-compaction', () => {
  beforeEach(() => {
    generateTextMock.mockReset()
  })

  it('distinguishes atomic-core engines from Ollama and Cloud providers', () => {
    expect(isCoreCompactionProvider('llamacpp-upstream')).toBe(true)
    expect(isCoreCompactionProvider('ollama')).toBe(false)
    expect(isCoreCompactionProvider('openai')).toBe(false)
    expect(isCoreCompactionProvider('anthropic')).toBe(false)
  })

  it('picks the latest user turn boundary for manual compaction when under budget', () => {
    const messages: ContextChatMessage[] = [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Turn 1' },
      { role: 'assistant', content: 'Reply 1' },
      { role: 'user', content: 'Turn 2' },
      { role: 'assistant', content: 'Reply 2' },
      { role: 'user', content: 'Turn 3' },
    ]
    expect(
      chooseCompactionKeepFrom({ messages, windowTokens: 32768 })
    ).toBe(5)
  })

  it('returns undefined when there is only one user turn to keep', () => {
    const messages: ContextChatMessage[] = [
      { role: 'system', content: 'System' },
      { role: 'user', content: 'Only turn' },
      { role: 'assistant', content: 'Only reply' },
    ]
    expect(chooseCompactionKeepFrom({ messages })).toBeUndefined()
  })

  it('carries an existing conversation_summary forward when building the transcript', () => {
    const messages: ContextChatMessage[] = [
      {
        role: 'system',
        content:
          'Base prompt\n\n<conversation_summary>\nUser is on CachyOS KDE.\n</conversation_summary>',
      },
      { role: 'user', content: 'Set context length to 32K' },
      { role: 'assistant', content: 'Done.' },
      { role: 'user', content: 'Next question' },
    ]
    const { transcript, summarizedCount } = formatCompactionTranscript(
      messages,
      3
    )
    expect(summarizedCount).toBe(2)
    expect(transcript).toContain('Previous summary:\nUser is on CachyOS KDE.')
    expect(transcript).toContain('User:\nSet context length to 32K')
    expect(transcript).toContain('Assistant:\nDone.')
  })

  it('strips residual <think> blocks from model summaries', () => {
    expect(
      stripReasoningTags('<think>internal plan</think>\n- Key fact A\n- Key fact B')
    ).toBe('- Key fact A\n- Key fact B')
  })

  it('summarizes older turns via generateText and returns a CompactResult', async () => {
    generateTextMock.mockResolvedValueOnce({
      text: '<think>reasoning</think>User configured Ollama on KDE with 32K context.',
    })
    const messages: ContextChatMessage[] = [
      { role: 'system', content: 'Be concise.' },
      { role: 'user', content: 'First message '.repeat(40) },
      { role: 'assistant', content: 'First answer '.repeat(40) },
      { role: 'user', content: 'Latest question' },
    ]

    const outcome = await compactRemoteContext({
      model: {} as LanguageModel,
      messages,
      windowTokens: 32768,
    })

    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.result.summary).toBe(
        'User configured Ollama on KDE with 32K context.'
      )
      expect(outcome.result.keepFrom).toBe(3)
      expect(outcome.result.summarizedCount).toBe(2)
      expect(outcome.result.tokensBefore).toBeGreaterThan(
        outcome.result.tokensAfter
      )
      expect(outcome.result.cached).toBe(false)
    }
  })
})
