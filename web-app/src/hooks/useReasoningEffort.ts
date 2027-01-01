import { useEffect } from 'react'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  buildOllamaAuthHeaders,
  fetchOllamaModelShow,
  isOllamaProvider,
} from '@/lib/ollama-metadata'
import { modelReasoningEffort } from '@/lib/reasoning-effort'

const probedOllamaReasoningKeys = new Set<string>()

/**
 * The reasoning effort as the composer shows it: the scale the selected model
 * can express and the level the stored preference lands on within it.
 *
 * The Add menu, chip and effort panel all use the effective model level.
 * A model that requires thinking can have a level even with the preference off.
 */
export const useReasoningEffort = () => {
  const { t } = useTranslation()
  const disableReasoning = useGeneralSetting((state) => state.disableReasoning)
  const reasoningBudget = useGeneralSetting((state) => state.reasoningBudget)
  const selectedModel = useModelProvider((state) => state.selectedModel)
  const selectedProvider = useModelProvider((state) => state.selectedProvider)
  const providerBaseUrl = useModelProvider(
    (state) =>
      state.providers?.find((p) => p.provider === state.selectedProvider)
        ?.base_url
  )

  // Lazily hydrate per-model reasoning levels from Ollama's `/api/show` for
  // already-saved Ollama models that predate dynamic thinking discovery.
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !('__TAURI_INTERNALS__' in window) ||
      !isOllamaProvider(selectedProvider) ||
      !providerBaseUrl ||
      !selectedModel?.id ||
      selectedModel.reasoning !== undefined
    ) {
      return
    }
    const storeState = useModelProvider.getState?.()
    const provider = storeState?.getProviderByName?.(selectedProvider)
    if (!provider?.base_url) return

    const probeKey = `${provider.base_url}::${selectedModel.id}`
    if (probedOllamaReasoningKeys.has(probeKey)) return
    probedOllamaReasoningKeys.add(probeKey)

    const modelId = selectedModel.id
    const providerName = selectedProvider
    void fetchOllamaModelShow(
      provider.base_url,
      modelId,
      buildOllamaAuthHeaders(provider)
    )
      .then((show) => {
        if (!show?.reasoning) {
          probedOllamaReasoningKeys.delete(probeKey)
          return
        }
        const latestState = useModelProvider.getState?.()
        const currentProvider = latestState?.getProviderByName?.(providerName)
        if (!currentProvider || !latestState?.updateProvider) return
        let changed = false
        const nextModels = currentProvider.models.map((m) => {
          if (m.id !== modelId) return m
          changed = true
          const existingCaps = m.capabilities ?? []
          const nextCaps =
            show.reasoning?.supportsThinking &&
            !m._userConfiguredCapabilities &&
            !existingCaps.includes('reasoning')
              ? [...existingCaps, 'reasoning']
              : m.capabilities
          return {
            ...m,
            reasoning: show.reasoning,
            ...(nextCaps !== m.capabilities ? { capabilities: nextCaps } : {}),
          }
        })
        if (changed) {
          latestState.updateProvider(providerName, { models: nextModels })
        }
      })
      .catch(() => {
        probedOllamaReasoningKeys.delete(probeKey)
      })
  }, [
    selectedProvider,
    providerBaseUrl,
    selectedModel?.id,
    selectedModel?.reasoning,
  ])

  const { enabled, canDisable, levels, level, shownLevel } =
    modelReasoningEffort(
      selectedProvider,
      selectedModel,
      disableReasoning,
      reasoningBudget
    )
  const levelLabel = shownLevel
    ? t(`common:reasoningEffort.${shownLevel}`)
    : undefined

  const canToggle = canDisable && levels.length > 0
  const setReasoningEnabled = (on: boolean) => {
    if (!canToggle) return
    // Keep the last effort across toggles. Older profiles may store Off as
    // the budget itself, in which case there is no previous level to restore.
    useGeneralSetting.setState(({ reasoningBudget }) => ({
      disableReasoning: !on,
      reasoningBudget:
        on && reasoningBudget === 'off' ? 'medium' : reasoningBudget,
    }))
  }

  return {
    canToggle,
    setReasoningEnabled,
    enabled,
    canDisable,
    preferenceDisabled: disableReasoning,
    hasModel: Boolean(selectedModel),
    levels,
    level,
    shownLevel,
    levelLabel,
  }
}
