/**
 * Tauri Theme Service - Desktop implementation
 */

import { Theme } from '@tauri-apps/api/window'
import { getAllWebviewWindows, type WebviewWindow } from '@tauri-apps/api/webviewWindow'
import type { ThemeMode } from './types'
import { DefaultThemeService } from './default'

export class TauriThemeService extends DefaultThemeService {
  async setTheme(theme: ThemeMode): Promise<void> {
    try {
      // On Linux, tao's `Window::set_theme(None)` unconditionally calls
      // `gtk_settings.set_gtk_application_prefer_dark_theme(false)`, flipping
      // dark KDE Plasma sessions into light mode. Resolve `null` (auto) to the
      // current OS dark preference instead.
      const resolvedTheme =
        theme === null && typeof IS_LINUX !== 'undefined' && IS_LINUX
          ? window.matchMedia?.('(prefers-color-scheme: dark)')?.matches
            ? 'dark'
            : 'light'
          : theme
      const tauriTheme = resolvedTheme as Theme | null

      // Update all open windows, not just the current one
      const allWindows = await getAllWebviewWindows()

      // Convert to array if it's not already
      const windowsArray: WebviewWindow[] = Array.isArray(allWindows)
        ? allWindows
        : Object.values(allWindows)

      await Promise.all(
        windowsArray.map(async (window) => {
          try {
            await window.setTheme(tauriTheme)
          } catch (error) {
            console.error(
              `Failed to set theme for window ${window.label}:`,
              error
            )
          }
        })
      )
    } catch (error) {
      console.error('Error setting theme in Tauri:', error)
      throw error
    }
  }

  getCurrentWindow() {
    return {
      setTheme: (theme: ThemeMode): Promise<void> => {
        return this.setTheme(theme)
      },
    }
  }
}
