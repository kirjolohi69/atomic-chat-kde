import { describe, expect, it } from 'vitest'
import {
  applyAtomicAgentTurnEvent,
  backfillAssistantReasoningFromSession,
  buildSyncProviderPayload,
  createEmptyAssistantMessage,
  mapApprovalModeToCodingMode,
  partitionAgentAttachments,
  sessionPayloadToUiMessages,
  type AtomicAgentTurnDraft,
} from '../events'

describe('atomic-agent events & config helpers', () => {
  it('enforces no Turbo locally and allows Turbo only on isolated VM targets', () => {
    expect(mapApprovalModeToCodingMode('manual', false)).toBe('default')
    expect(mapApprovalModeToCodingMode('auto', false)).toBe('auto')
    // Local sessions cap skip/full at `auto` — never `bypass` (Turbo).
    expect(mapApprovalModeToCodingMode('skip', false)).toBe('auto')
    expect(mapApprovalModeToCodingMode('full', false)).toBe('auto')
    expect(mapApprovalModeToCodingMode('full', true)).toBe('plan')

    // Isolated Remote VM target allows Turbo and honors defaultTurbo.
    expect(
      mapApprovalModeToCodingMode('skip', false, { allowTurbo: true })
    ).toBe('bypass')
    expect(
      mapApprovalModeToCodingMode(undefined, false, {
        allowTurbo: true,
        defaultTurbo: true,
      })
    ).toBe('bypass')
    expect(
      mapApprovalModeToCodingMode('manual', false, {
        allowTurbo: true,
        defaultTurbo: true,
      })
    ).toBe('default')
  })

  it('partitions multimodal attachments according to vision capability and skips unsupported audio/video', () => {
    const files = [
      {
        name: 'screenshot.png',
        mediaType: 'image/png',
        url: 'data:image/png;base64,iVBORw0KGgo=',
      },
      {
        name: 'clip.mp4',
        mediaType: 'video/mp4',
        url: 'data:video/mp4;base64,AAAA',
      },
      {
        name: 'notes.txt',
        mediaType: 'text/plain',
        url: '',
        inlineContent: 'hello world',
      },
    ]

    const withVision = partitionAgentAttachments(files, true)
    expect(withVision.images).toHaveLength(1)
    expect(withVision.images[0].name).toBe('screenshot.png')
    expect(withVision.inlineNotes).toHaveLength(1)
    expect(withVision.warnings).toHaveLength(1)
    expect(withVision.warnings[0]).toContain('clip.mp4')

    const withoutVision = partitionAgentAttachments(files, false)
    expect(withoutVision.images).toHaveLength(0)
    expect(withoutVision.warnings).toHaveLength(2)
  })

  it('builds a provider sync payload from Ollama and Cloud providers', () => {
    const payload = buildSyncProviderPayload(
      {
        provider: 'ollama',
        base_url: 'http://localhost:11434/v1',
        api_key: '',
        active: true,
        models: [],
        settings: [],
      } as unknown as ModelProvider,
      {
        id: 'mistral-5-nano:latest',
        contextLength: 131072,
        capabilities: ['completion', 'tools'],
      } as unknown as Model
    )
    expect(payload).toEqual({
      providerId: 'ollama',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: '',
      model: 'mistral-5-nano:latest',
      contextWindow: 131072,
      supportsVision: false,
      supportsTools: true,
    })

    const overridden = buildSyncProviderPayload(
      {
        provider: 'ollama',
        base_url: 'http://localhost:11434/v1',
        api_key: '',
        active: true,
        models: [],
        settings: [],
      } as unknown as ModelProvider,
      {
        id: 'qwen4:35b-a3b-q4_K_M',
        contextLength: 1048576,
        capabilities: ['completion', 'tools'],
      } as unknown as Model,
      131072,
      'high'
    )
    expect(overridden.contextWindow).toBe(131072)
    expect(overridden.reasoningEffort).toBe('high')

    const nonReasoning = buildSyncProviderPayload(
      {
        provider: 'ollama',
        base_url: 'http://localhost:11434/v1',
        api_key: '',
        active: true,
        models: [],
        settings: [],
      } as unknown as ModelProvider,
      {
        id: 'llama3.2:3b',
        contextLength: 32768,
        capabilities: ['completion', 'tools'],
      } as unknown as Model,
      32768,
      'high'
    )
    expect(nonReasoning.reasoningEffort).toBeUndefined()
  })

  it('reduces reasoning, plan updates, tool calls, tool results, and text chunks', () => {
    let draft: AtomicAgentTurnDraft = {
      assistantMessage: createEmptyAssistantMessage('asst-1'),
      plan: [],
      didTouchFiles: false,
    }

    draft = applyAtomicAgentTurnEvent(draft, {
      event: 'session_id',
      data: { session_id: 'sess-123' },
    })
    expect(draft.sessionId).toBe('sess-123')

    draft = applyAtomicAgentTurnEvent(draft, {
      event: 'plan_updated',
      data: {
        plan: {
          items: [
            { step: 'Inspect files', status: 'in_progress' },
            { step: 'Apply fix', status: 'pending' },
          ],
        },
      },
    })
    expect(draft.plan).toEqual([
      { step: 'Inspect files', status: 'in_progress' },
      { step: 'Apply fix', status: 'pending' },
    ])

    draft = applyAtomicAgentTurnEvent(draft, {
      event: 'reasoning_progress',
      data: { text: 'Checking repo...' },
    })
    expect(draft.assistantMessage.parts[0]).toEqual({
      type: 'reasoning',
      text: 'Checking repo...',
      state: 'streaming',
    })
    draft = applyAtomicAgentTurnEvent(draft, {
      event: 'tool_progress',
      data: {
        call_id: '0:0',
        tool: 'os.fs.write',
        line: 'Writing app.ts',
      },
    })
    draft = applyAtomicAgentTurnEvent(draft, {
      event: 'tool_result',
      data: {
        call_id: '0:0',
        tool: 'os.fs.write',
        status: 'ok',
        summary: 'Wrote 12 lines',
      },
    })
    expect(draft.didTouchFiles).toBe(true)

    draft = applyAtomicAgentTurnEvent(draft, {
      event: 'turn_phase',
      data: { phase: 'processing_prompt' },
    })
    expect(draft.status).toBe('Processing prompt…')

    draft = applyAtomicAgentTurnEvent(draft, {
      event: 'chunk',
      data: { choices: [{ delta: { content: 'Done!' } }] },
    })
    draft = applyAtomicAgentTurnEvent(draft, {
      event: 'usage',
      data: { usage: { total_tokens: 4200 } },
    })

    expect(draft.tokens).toBe(4200)
    expect(draft.assistantMessage.parts).toHaveLength(3)
    expect(draft.assistantMessage.parts[0]).toEqual({
      type: 'reasoning',
      text: 'Checking repo...',
      state: 'done',
    })
    expect(draft.assistantMessage.parts[1]).toMatchObject({
      type: 'dynamic-tool',
      toolName: 'os.fs.write',
      state: 'output-available',
      output: 'Wrote 12 lines',
    })
    expect(draft.assistantMessage.parts[2]).toEqual({
      type: 'text',
      text: 'Done!',
    })
  })

  it('backfills non-streamed reasoning from refreshed session turns only when live reasoning is absent', () => {
    const liveWithoutReasoning = {
      ...createEmptyAssistantMessage('asst-live'),
      parts: [{ type: 'text' as const, text: 'Final answer.' }],
    }
    const hydrated = sessionPayloadToUiMessages({
      turns: [
        { kind: 'user', text: 'Check diff', at: 1 },
        {
          kind: 'assistant_reply',
          reasoning: 'Analyzed commit 3d15d6a in detail.',
          text: 'Final answer.',
          at: 2,
        },
      ],
    })
    const backfilled = backfillAssistantReasoningFromSession(
      liveWithoutReasoning,
      hydrated.messages
    )
    expect(backfilled.parts).toEqual([
      {
        type: 'reasoning',
        text: 'Analyzed commit 3d15d6a in detail.',
        state: 'done',
      },
      { type: 'text', text: 'Final answer.' },
    ])

    // Does not duplicate when live reasoning was already streamed.
    const unchanged = backfillAssistantReasoningFromSession(
      backfilled,
      hydrated.messages
    )
    expect(unchanged).toBe(backfilled)
  })

  it('hydrates saved Atomic Agent session messages, plan items, and real contextUsage', () => {
    const hydrated = sessionPayloadToUiMessages({
      session: {
        messages: [
          { id: 'u1', role: 'user', content: 'Build a counter' },
          { id: 'a1', role: 'assistant', content: 'Created counter.ts' },
        ],
        plan: {
          items: [{ step: 'Create counter.ts', status: 'completed' }],
        },
        contextUsage: {
          tokens: 48210,
          contextWindow: 131072,
        },
      },
    })
    expect(hydrated.messages).toHaveLength(2)
    expect(hydrated.messages[0].role).toBe('user')
    expect(hydrated.messages[1].role).toBe('assistant')
    expect(hydrated.plan).toEqual([
      { step: 'Create counter.ts', status: 'completed' },
    ])
    expect(hydrated.contextTokens).toBe(48210)
    expect(hydrated.contextWindow).toBe(131072)

    const unknownUsage = sessionPayloadToUiMessages({
      messages: [],
      contextUsage: {
        tokens: null,
        contextWindow: 131072,
      },
    })
    expect(unknownUsage.contextTokens).toBeNull()
    expect(unknownUsage.contextWindow).toBe(131072)
  })

  it('hydrates Atomic Agent SessionState.turns with tool calls, results, reasoning, and replies', () => {
    const hydrated = sessionPayloadToUiMessages({
      id: 'sess-turns-1',
      turns: [
        { kind: 'user', text: 'Run tests in platinum-md-next', at: 1000 },
        {
          kind: 'assistant_tool_call',
          tool: 'os.shell.run',
          args: { command: 'npm test' },
          done_line: 'Ran npm test',
          reasoning: 'Checking test suite status first.',
          at: 1001,
        },
        {
          kind: 'tool_result',
          tool: 'os.shell.run',
          status: 'ok',
          summary: '120 tests passed',
          at: 1002,
        },
        { kind: 'user', text: 'also check git status', steered: true, at: 1003 },
        {
          kind: 'assistant_reply',
          text: 'All 120 tests passed.',
          reasoning: 'Ready to summarize.',
          at: 1004,
        },
      ],
      contextUsage: {
        tokens: 51200,
        contextWindow: 131072,
      },
    })

    expect(hydrated.messages).toHaveLength(2)
    expect(hydrated.messages[0]).toMatchObject({
      role: 'user',
      parts: [{ type: 'text', text: 'Run tests in platinum-md-next' }],
    })
    expect(hydrated.messages[1].role).toBe('assistant')
    expect(hydrated.messages[1].parts).toEqual([
      { type: 'reasoning', text: 'Checking test suite status first.' },
      {
        type: 'dynamic-tool',
        toolName: 'os.shell.run',
        toolCallId: 'turn-call-0',
        state: 'output-available',
        input: {
          description: 'Ran npm test',
          args: { command: 'npm test' },
        },
        output: '120 tests passed',
      },
      { type: 'reasoning', text: 'Ready to summarize.' },
      { type: 'text', text: 'All 120 tests passed.' },
    ])
    expect(hydrated.contextTokens).toBe(51200)
    expect(hydrated.contextWindow).toBe(131072)
  })

  it('strips internal <atomic_attached_images> context blocks from display text while preserving raw turn text for Rewind', () => {
    const rawUserTurn =
      'Check this screenshot\n\n<atomic_attached_images>\n### Attached image: screen.png\nPR #69 Actions run\n</atomic_attached_images>'
    const hydrated = sessionPayloadToUiMessages({
      id: 'sess-img-1',
      turns: [{ kind: 'user', text: rawUserTurn, at: 2000 }],
    })

    expect(hydrated.messages).toHaveLength(1)
    expect(hydrated.messages[0].parts).toEqual([
      { type: 'text', text: 'Check this screenshot' },
    ])
    expect(
      (hydrated.messages[0].metadata as { atomicTurnText?: string })
        ?.atomicTurnText
    ).toBe(rawUserTurn)
  })

  it('forwards xhigh/max effort and respects explicit supportsThinking: false in buildSyncProviderPayload', () => {
    const ollamaProvider = {
      provider: 'ollama',
      base_url: 'http://localhost:11434/v1',
    } as ModelProvider

    const qwen4 = {
      id: 'qwen4:35b-a3b-q4_K_M',
      capabilities: ['completion', 'vision', 'tools', 'reasoning'],
      reasoning: {
        supportsThinking: true,
        canDisable: true,
        effortKwarg: 'reasoning_effort',
        effortValues: ['low', 'high', 'xhigh'],
        offValue: 'none',
      },
    } as Model
    expect(
      buildSyncProviderPayload(ollamaProvider, qwen4, 262144, 'xhigh')
        .reasoningEffort
    ).toBe('xhigh')

    const nonThinking = {
      id: 'qwen4-instruct-no-think',
      capabilities: ['completion'],
      reasoning: { supportsThinking: false },
    } as Model
    expect(
      buildSyncProviderPayload(ollamaProvider, nonThinking, 65536, 'high')
        .reasoningEffort
    ).toBeUndefined()
  })

  it('does not backfill previous turn reasoning when the latest server turn ended on a user message', () => {
    const liveFailedAssistant = createEmptyAssistantMessage('asst-2')
    const refreshedMessages = [
      {
        id: 'u1',
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: 'First question' }],
      },
      {
        id: 'a1',
        role: 'assistant' as const,
        parts: [
          { type: 'reasoning' as const, text: 'Turn 1 chain of thought' },
          { type: 'text' as const, text: 'First answer' },
        ],
      },
      {
        id: 'u2',
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: 'Second question that aborted' }],
      },
    ]

    const result = backfillAssistantReasoningFromSession(
      liveFailedAssistant,
      refreshedMessages
    )
    expect(result).toBe(liveFailedAssistant)
    expect(result.parts).toEqual([])
  })
})
