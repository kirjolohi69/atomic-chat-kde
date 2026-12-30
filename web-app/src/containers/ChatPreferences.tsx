import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Card, CardItem } from '@/containers/Card'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  useGeneralSetting,
  type ReasoningBudgetLevel,
} from '@/hooks/useGeneralSetting'
import { DEFAULT_USER_IMPERSONATION_PROMPT } from '@/lib/user-impersonation'
import { ChevronsUpDown, RotateCcw } from '@/components/icons/lucide'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

const THINKING_EFFORT_LABELS = {
  off: 'settings:general.thinkingOff',
  low: 'settings:general.thinkingLow',
  medium: 'settings:general.thinkingMedium',
  high: 'settings:general.thinkingHigh',
  xhigh: 'settings:general.thinkingXhigh',
  max: 'settings:general.thinkingMax',
} as const satisfies Record<ReasoningBudgetLevel, string>

export function ChatPreferences() {
  const { t } = useTranslation()
  const {
    spellCheckChatInput,
    setSpellCheckChatInput,
    reasoningBudget,
    setReasoningBudget,
    disableReasoning,
    setDisableReasoning,
    userImpersonationPrompt,
    setUserImpersonationPrompt,
    resetUserImpersonationPrompt,
  } = useGeneralSetting()
  const thinkingEffort = disableReasoning ? 'off' : reasoningBudget
  const isCustomImpersonationPrompt =
    userImpersonationPrompt !== DEFAULT_USER_IMPERSONATION_PROMPT
  function changeThinkingEffort(value: string) {
    if (!Object.hasOwn(THINKING_EFFORT_LABELS, value)) return
    if (value !== 'off') setReasoningBudget(value as ReasoningBudgetLevel)
    setDisableReasoning(value === 'off')
  }
  return (
    <Card title={t('settings:chatBehavior.title')}>
      <CardItem
        title={t('settings:others.spellCheck', {
          ns: 'settings',
        })}
        description={t('settings:others.spellCheckDesc', {
          ns: 'settings',
        })}
        actions={
          <Switch
            aria-label={t('settings:others.spellCheck')}
            checked={spellCheckChatInput}
            onCheckedChange={(e) => setSpellCheckChatInput(e)}
          />
        }
      />
      <CardItem
        title={t('settings:general.thinkingEffort')}
        description={t('settings:general.thinkingEffortDesc')}
        classNameWrapperAction="w-48 max-w-[50%]"
        actions={
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between"
                aria-label={`${t('settings:general.thinkingEffort')} · ${t(THINKING_EFFORT_LABELS[thinkingEffort])}`}
              >
                <span className="truncate">
                  {t(THINKING_EFFORT_LABELS[thinkingEffort])}
                </span>
                <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup
                value={thinkingEffort}
                onValueChange={changeThinkingEffort}
              >
                {Object.entries(THINKING_EFFORT_LABELS).map(
                  ([value, label]) => (
                    <DropdownMenuRadioItem key={value} value={value}>
                      {t(label)}
                    </DropdownMenuRadioItem>
                  )
                )}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <CardItem
        column
        title="User impersonation prompt"
        description="Instruction sent when you click the Impersonate button in chat to draft a reply from your perspective. If you already typed a partial draft, the model continues from it."
        actions={
          <div className="mt-2.5 space-y-2">
            <Textarea
              aria-label="User impersonation prompt"
              id="settings-user-impersonation-prompt"
              value={userImpersonationPrompt}
              onChange={(event) =>
                setUserImpersonationPrompt(event.target.value)
              }
              placeholder={DEFAULT_USER_IMPERSONATION_PROMPT}
              rows={3}
              className="min-h-20 resize-y text-sm"
            />
            {isCustomImpersonationPrompt && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={resetUserImpersonationPrompt}
                  className="h-7 gap-1.5 text-xs text-muted-foreground"
                >
                  <RotateCcw className="size-3.5" />
                  Reset to default
                </Button>
              </div>
            )}
          </div>
        }
      />
    </Card>
  )
}
