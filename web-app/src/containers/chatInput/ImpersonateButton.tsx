import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { IconPlayerStopFilled, IconWand } from '@/components/icons/tabler'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useMessages } from '@/hooks/useMessages'
import { useModelProvider } from '@/hooks/useModelProvider'
import { usePrompt } from '@/hooks/usePrompt'
import { useServiceHub } from '@/hooks/useServiceHub'
import { useThreadManagementStore } from '@/hooks/useThreadManagement'
import { renderInstructions } from '@/lib/instructionTemplate'
import { ModelFactory } from '@/lib/model-factory'
import { extractModelErrorMessage } from '@/lib/modelErrorMessage'
import {
  getSamplingParamsForThread,
  resolveAssistantForThread,
} from '@/lib/samplingParams'
import { streamUserImpersonation } from '@/lib/user-impersonation'
import { cn } from '@/lib/utils'
import { ensureRemoteProviderReady } from '@/utils/ensureRemoteProviderReady'
import { isLocalProvider } from '@/utils/registerRemoteProvider'

type ImpersonateButtonProps = {
  /** Composer draft key (`ChatInput`'s `composerThreadKey`). */
  threadKey: string
  /** Active persisted thread id, if any. */
  threadId?: string
  /** Active project id, if starting a chat inside a project. */
  projectId?: string
  /** Disable starting a new impersonation while an assistant reply is streaming. */
  disabled?: boolean
  className?: string
  onComplete?: () => void
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  return (error as { name?: string }).name === 'AbortError'
}

export const ImpersonateButton = memo(function ImpersonateButton({
  threadKey,
  threadId,
  projectId,
  disabled = false,
  className,
  onComplete,
}: ImpersonateButtonProps) {
  const serviceHub = useServiceHub()
  const [isImpersonating, setIsImpersonating] = useState(false)
  const abortControllerRef = useRef<AbortController | null>(null)

  const abortActive = useCallback(() => {
    const controller = abortControllerRef.current
    if (!controller) return
    abortControllerRef.current = null
    controller.abort()
    setIsImpersonating(false)
  }, [])

  // Abort cleanly if the user switches threads/composers or unmounts.
  useEffect(() => {
    return () => {
      abortActive()
    }
  }, [threadKey, abortActive])

  // If the assistant starts streaming (e.g. user sent the message), stop impersonating.
  useEffect(() => {
    if (disabled && isImpersonating) {
      abortActive()
    }
  }, [disabled, isImpersonating, abortActive])

  const handleClick = useCallback(async () => {
    if (isImpersonating) {
      abortActive()
      return
    }

    const { selectedModel, selectedProvider, getProviderByName } =
      useModelProvider.getState()
    const provider = selectedProvider
      ? getProviderByName(selectedProvider)
      : undefined

    if (!selectedModel || !provider) {
      toast.error('Select a model first to use impersonation.')
      return
    }

    const previousDraft = usePrompt.getState().getDraft(threadKey)
    const threadMessages = threadId
      ? useMessages.getState().getMessages(threadId)
      : []

    const projectAssistantId = projectId
      ? useThreadManagementStore.getState().getFolderById(projectId)
          ?.assistantId
      : undefined
    const assistant = resolveAssistantForThread(threadId, projectAssistantId)
    const systemPrompt = renderInstructions(assistant?.instructions)
    const { params, overridden } = getSamplingParamsForThread(
      threadId,
      projectAssistantId
    )
    const impersonationPrompt =
      useGeneralSetting.getState().userImpersonationPrompt

    const controller = new AbortController()
    abortControllerRef.current = controller
    setIsImpersonating(true)

    let receivedAnyText = false

    try {
      if (!isLocalProvider(provider.provider)) {
        await ensureRemoteProviderReady(provider, serviceHub)
      }
      if (controller.signal.aborted) return

      const model = await ModelFactory.createModel(
        selectedModel.id,
        provider,
        overridden ? params : {}
      )
      if (controller.signal.aborted) return

      await streamUserImpersonation({
        model,
        systemPrompt,
        threadMessages,
        impersonationPrompt,
        draftText: previousDraft,
        abortSignal: controller.signal,
        onUpdate: (text) => {
          if (controller.signal.aborted) return
          receivedAnyText = true
          usePrompt.getState().setDraft(threadKey, text)
        },
      })

      if (!controller.signal.aborted) {
        onComplete?.()
      }
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return
      }
      if (!receivedAnyText) {
        usePrompt.getState().setDraft(threadKey, previousDraft)
      }
      toast.error('Impersonation failed', {
        description: extractModelErrorMessage(error),
      })
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null
        setIsImpersonating(false)
      }
    }
  }, [
    isImpersonating,
    abortActive,
    threadKey,
    threadId,
    projectId,
    serviceHub,
    onComplete,
  ])

  const label = isImpersonating ? 'Stop impersonation' : 'Impersonate user'

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="impersonate-button"
            aria-label={label}
            aria-pressed={isImpersonating}
            disabled={disabled && !isImpersonating}
            onClick={() => void handleClick()}
            className={cn(
              isImpersonating && 'bg-foreground/10 text-foreground',
              className
            )}
          >
            {isImpersonating ? (
              <IconPlayerStopFilled
                size={16}
                className="text-foreground animate-pulse"
              />
            ) : (
              <IconWand size={16} className="text-muted-foreground" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
})

export default ImpersonateButton
