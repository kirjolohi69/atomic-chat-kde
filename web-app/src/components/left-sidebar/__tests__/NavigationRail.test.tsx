import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const location = vi.hoisted(() => ({ pathname: '/' }))

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => location,
  useNavigate: () => vi.fn(),
  Link: ({
    children,
    to,
    ...props
  }: {
    children: React.ReactNode
    to: string
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('@/components/ui/sidebar', () => ({
  useSidebar: () => ({
    isMobile: false,
    setOpen: vi.fn(),
    setOpenMobile: vi.fn(),
  }),
}))

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
}))

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}))

const open = vi.hoisted(() => vi.fn())
const account = vi.hoisted(() => ({
  status: vi.fn(async () => ({ signedIn: false, user: null }) as unknown),
  onChanged: vi.fn(async () => () => {}),
}))
vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => ({ opener: () => ({ open }) }),
  getServiceHub: () => ({ account: () => account }),
}))

const platform = vi.hoisted(() => ({ accounts: true }))
vi.mock('@/lib/platform/const', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/platform/const')>()
  return {
    PlatformFeatures: new Proxy(actual.PlatformFeatures, {
      get: (target, key) =>
        key in platform
          ? platform[key as keyof typeof platform]
          : target[key as keyof typeof target],
    }),
  }
})

vi.mock('@/services/support/diagnostics', () => ({
  collectSupportMeta: vi.fn(async () => ({})),
  hashSupportMeta: () => 'hash',
}))

import { useSupportChatStore } from '@/stores/support-chat-store'
import { resetAccountStore } from '@/stores/account-store'
import { NavigationRail } from '../NavigationRail'

it('leaves unvisited rail sections unmarked and hides the local server tab', () => {
  const { container } = render(<NavigationRail section="chat" />)
  expect(screen.queryByTestId('rail-server')).not.toBeInTheDocument()
  expect(screen.getByTestId('rail-models')).toHaveAttribute('href', '/endpoints/')
  expect(container.querySelector('[data-feature-mark]')).toBeNull()
})

describe('NavigationRail help menu', () => {
  beforeEach(() => {
    open.mockReset()
    useSupportChatStore.setState({ sheetOpen: false, messages: [] })
    resetAccountStore()
  })

  it('links to Atomic Chat KDE GitHub issues without upstream support chat', async () => {
    const user = userEvent.setup()
    render(<NavigationRail section="chat" />)

    await user.click(screen.getByTestId('rail-account'))
    await user.click(
      screen.getByRole('button', { name: 'common:navigation.help' })
    )

    const issueButton = await screen.findByRole('button', {
      name: 'common:navigation.newGithubIssue',
    })
    const items = (await screen.findAllByRole('button')).filter((button) =>
      button.closest('[data-slot="popover-content"]')
    )
    expect(items.map((item) => item.textContent)).toEqual([
      'common:navigation.newGithubIssue',
    ])
    expect(screen.queryByTestId('help-chat-with-us')).not.toBeInTheDocument()

    await user.click(issueButton)
    expect(open).toHaveBeenCalledWith(
      'https://github.com/kirjolohi69/atomic-chat-kde/issues/new'
    )
  })
})

describe('NavigationRail account item', () => {
  const ada = {
    id: 'u1',
    email: 'ada@example.com',
    displayName: 'Ada Lovelace',
    avatarUrl: null,
  }

  beforeEach(() => {
    useSupportChatStore.setState({ sheetOpen: false })
    resetAccountStore()
    platform.accounts = true
    location.pathname = '/'
    account.status.mockReset()
    account.status.mockResolvedValue({ signedIn: false, user: null })
    account.onChanged.mockClear()
  })

  it('is absent while the accounts flag is off', () => {
    platform.accounts = false
    render(<NavigationRail section="chat" />)

    expect(screen.queryByTestId('rail-account')).not.toBeInTheDocument()
    expect(account.status).not.toHaveBeenCalled()
  })

  it('links to Account inside Settings through the profile menu', async () => {
    render(<NavigationRail section="chat" />)

    const item = screen.getByTestId('rail-account')
    await userEvent.click(item)
    expect(
      await screen.findByRole('link', { name: 'common:navigation.signIn' })
    ).toHaveAttribute('href', '/settings/account')
    expect(item).not.toHaveAttribute('aria-current')
    expect(item.previousElementSibling).toBe(
      screen.getByTestId('rail-settings')
    )
    await waitFor(() => expect(account.status).toHaveBeenCalledTimes(1))
    expect(account.onChanged).toHaveBeenCalledTimes(1)
  })

  it('shows the sign-in icon while signed out', async () => {
    render(<NavigationRail section="chat" />)

    const item = screen.getByTestId('rail-account')
    await waitFor(() => expect(account.status).toHaveBeenCalled())
    expect(item).toHaveAttribute('aria-label', 'common:navigation.signIn')
    expect(item.querySelector('[data-iconoir="profile-circle"]')).not.toBeNull()
    expect(screen.queryByTestId('account-avatar')).not.toBeInTheDocument()
  })

  it('shows the avatar with initials once signed in', async () => {
    account.status.mockResolvedValue({ signedIn: true, user: ada })
    render(<NavigationRail section="chat" />)

    const avatar = await screen.findByTestId('account-avatar')
    const item = screen.getByTestId('rail-account')
    expect(item).toContainElement(avatar)
    expect(avatar).toHaveTextContent('AL')
    await userEvent.click(item)
    expect(await screen.findByText(ada.displayName)).toBeInTheDocument()
    expect(screen.getByText(ada.email)).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'common:navigation.account' })
    ).toHaveAttribute('href', '/settings/account')
    expect(item).toHaveAttribute('aria-label', 'common:navigation.account')
    expect(item.querySelector('[data-iconoir="profile-circle"]')).toBeNull()
  })

  it('keeps Settings active while Account is open', async () => {
    location.pathname = '/settings/account'
    render(<NavigationRail section="settings" />)

    expect(screen.getByTestId('rail-settings')).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(screen.getByTestId('rail-account')).not.toHaveAttribute(
      'aria-current'
    )
    await waitFor(() => expect(account.status).toHaveBeenCalled())
  })
})
