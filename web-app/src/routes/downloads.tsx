import { createFileRoute, Navigate } from '@tanstack/react-router'

import { route } from '@/constants/routes'
import { DownloadsPage } from '@/containers/downloads/DownloadsPage'
import { PlatformFeatures } from '@/lib/platform/const'
import { PlatformFeature } from '@/lib/platform/types'
import { isPlatformAndroid } from '@/lib/platform/utils'

/**
 * Models Hub → Downloads: what is on this computer and how much room it
 * takes. `/hub?installed=true` stays the Hub's own "installed" filter.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const Route = createFileRoute(route.downloads as any)({
  component: DownloadsRoute,
})

function DownloadsRoute() {
  if (!PlatformFeatures[PlatformFeature.MODEL_HUB]) {
    return (
      <Navigate
        to={isPlatformAndroid() ? route.cloud.index : route.endpoints.index}
        replace
      />
    )
  }
  return <DownloadsPage />
}
