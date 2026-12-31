import { describe, expect, it } from 'vitest'
import {
  applyAtomicAgentTurnEvent,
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

  it('hydrates saved Atomic Agent session messages and plan items', () => {
    const hydrated = sessionPayloadToUiMessages({
      session: {
        messages: [
          { id: 'u1', role: 'user', content: 'Build a counter' },
          { id: 'a1', role: 'assistant', content: 'Created counter.ts' },
        ],
        plan: {
          items: [{ step: 'Create counter.ts', status: 'completed' }],
        },
      },
    })
    expect(hydrated.messages).toHaveLength(2)
    expect(hydrated.messages[0].role).toBe('user')
    expect(hydrated.messages[1].role).toBe('assistant')
    expect(hydrated.plan).toEqual([
      { step: 'Create counter.ts', status: 'completed' },
    ])
  })
})
