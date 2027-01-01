import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'

const invokeMock = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

import { useModelProvider } from '@/hooks/useModelProvider'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useReasoningEffort } from '@/hooks/useReasoningEffort'

describe('useReasoningEffort Ollama auto-hydration', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    useGeneralSetting.setState({
      disableReasoning: false,
      reasoningBudget: 'high',
    })
    useModelProvider.setState({
      providers: [],
      selectedProvider: '',
      selectedModel: null,
    })
  })

  it('hydrates Ollama reasoning levels once provider base_url becomes available and even if the caller unmounts mid-flight', async () => {
    let resolveShow: ((value: string) => void) | undefined
    invokeMock.mockImplementation((cmd: string, args?: { url?: string }) => {
      if (cmd === 'post_local_http' && args?.url === 'http://localhost:11434/api/show') {
        return new Promise<string>((resolve) => {
          resolveShow = resolve
        })
      }
      return Promise.reject(new Error(`unexpected ${cmd}`))
    })

    const qwen4 = {
      id: 'qwen4:35b-a3b-q4_K_M',
      model: 'qwen4:35b-a3b-q4_K_M',
      capabilities: ['completion', 'vision', 'tools'],
    } as Model

    // Initial state before Ollama's base_url finishes hydrating.
    useModelProvider.setState({
      providers: [
        {
          provider: 'ollama',
          active: true,
          base_url: '',
          settings: [],
          models: [qwen4],
        } as ModelProvider,
      ],
      selectedProvider: 'ollama',
      selectedModel: qwen4,
    })

    const { unmount } = renderHook(() => useReasoningEffort())
    expect(invokeMock).not.toHaveBeenCalled()

    // Once base_url arrives, the hook automatically queries /api/show.
    act(() => {
      useModelProvider.getState().updateProvider('ollama', {
        base_url: 'http://localhost:11434/v1',
      })
    })
    await waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1))

    // Unmounting before /api/show returns must not discard the store hydration.
    unmount()
    act(() => {
      resolveShow?.(
        JSON.stringify({
          capabilities: ['completion', 'vision', 'tools', 'thinking'],
          thinking: {
            values: [false, 'off', 'low', 'high', 'xhigh'],
            default: 'high',
          },
        })
      )
    })

    await waitFor(() => {
      expect(useModelProvider.getState().selectedModel?.reasoning).toEqual({
        supportsThinking: true,
        canDisable: true,
        effortKwarg: 'reasoning_effort',
        effortValues: ['low', 'high', 'xhigh'],
        offValue: 'none',
      })
    })
  })
})
