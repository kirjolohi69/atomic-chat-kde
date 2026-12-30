import { describe, expect, it, vi } from 'vitest'
import { ContentType, MessageStatus, type ThreadMessage } from '@janhq/core'
import {
  DEFAULT_USER_IMPERSONATION_PROMPT,
  buildImpersonationMessages,
  extractThreadMessageText,
  resolveImpersonationPrompt,
  streamUserImpersonation,
  stripStreamingReasoning,
} from '../user-impersonation'

const streamTextMock = vi.fn()
vi.mock('ai', async () => {
  const actual = await vi.importActual<typeof import('ai')>('ai')
  return {
    ...actual,
    streamText: (...args: unknown[]) => streamTextMock(...args),
  }
})

function makeMessage(
  role: 'user' | 'assistant' | 'system',
  text: string,
  status: MessageStatus = MessageStatus.Ready
): ThreadMessage {
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    object: 'thread.message',
    thread_id: 'thread-1',
    assistant_id: undefined,
    attachments: null,
    role,
    content: [{ type: ContentType.Text, text: { value: text, annotations: [] } }],
    status,
    created_at: Date.now(),
    completed_at: Date.now(),
  }
}

describe('user-impersonation', () => {
  it('strips completed and in-progress <think> tags cleanly', () => {
    expect(stripStreamingReasoning('<think>plan</think>\nHello there')).toBe(
      'Hello there'
    )
    expect(stripStreamingReasoning('<think>still thinking...')).toBe('')
    expect(stripStreamingReasoning('  Hi! <think>hidden')).toBe('Hi! ')
  })

  it('extracts text and ignores error or non-chat messages', () => {
    const messages = [
      makeMessage('user', 'Hey, what should we explore next?'),
      makeMessage('assistant', '<think>reasoning</think>\nLet us head north.'),
      makeMessage('assistant', 'broken error', MessageStatus.Error),
      makeMessage('system', 'ignored system'),
    ]

    expect(extractThreadMessageText(messages[1])).toBe('Let us head north.')

    const built = buildImpersonationMessages({
      threadMessages: messages,
      impersonationPrompt: 'Write as a skeptical traveler.',
    })
    expect(built).toEqual([
      { role: 'user', content: 'Hey, what should we explore next?' },
      { role: 'assistant', content: 'Let us head north.' },
      { role: 'user', content: 'Write as a skeptical traveler.' },
    ])
  })

  it('falls back to the default prompt and incorporates existing draft guidance', () => {
    expect(resolveImpersonationPrompt('   ')).toBe(
      DEFAULT_USER_IMPERSONATION_PROMPT
    )

    const built = buildImpersonationMessages({
      threadMessages: [makeMessage('assistant', 'Ready to depart?')],
      impersonationPrompt: '',
      draftText: 'Wait, before we go',
    })
    expect(built[built.length - 1]).toEqual({
      role: 'user',
      content: `${DEFAULT_USER_IMPERSONATION_PROMPT}\n\nContinue or expand the user's reply starting from this draft:\nWait, before we go`,
    })
  })

  it('streams chunks into onUpdate while stripping reasoning tags', async () => {
    async function* fakeStream() {
      yield '<think>secret '
      yield 'thoughts</think>'
      yield '\nSure, '
      yield "let's go!"
    }
    streamTextMock.mockReturnValueOnce({ textStream: fakeStream() })

    const updates: string[] = []
    const final = await streamUserImpersonation({
      model: {} as never,
      systemPrompt: 'You are a helpful guide.',
      threadMessages: [makeMessage('assistant', 'Shall we begin?')],
      impersonationPrompt: 'Reply enthusiastically as the user.',
      onUpdate: (text) => updates.push(text),
    })

    expect(streamTextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        system: 'You are a helpful guide.',
        messages: [
          { role: 'assistant', content: 'Shall we begin?' },
          { role: 'user', content: 'Reply enthusiastically as the user.' },
        ],
      })
    )
    expect(updates).toEqual(['Sure, ', "Sure, let's go!"])
    expect(final).toBe("Sure, let's go!")
  })
})
