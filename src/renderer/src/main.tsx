import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/albert-sans'
import '@fontsource-variable/source-serif-4/opsz.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import './styles/tokens.css'
import './styles/base.css'
import './styles/layout.css'
import './styles/chat.css'
import './styles/forms.css'
import './styles/features.css'
import './i18n.ts'
import { App } from './App.tsx'
import { QuickEntryWindow } from './components/QuickEntryWindow.tsx'
import { SkydiveWindow } from './components/SkydiveWindow.tsx'

const ArtifactAppWindow = lazy(() =>
  import('./components/ArtifactAppWindow.tsx').then((m) => ({ default: m.ArtifactAppWindow })),
)

const rawHash = window.location.hash || ''
const isQuickWindow = rawHash === '#quick'
const isSkydiveWindow = rawHash === '#skydive'
const appMatch = /^#app=(.+)$/.exec(rawHash)
const standaloneAppId = appMatch ? decodeURIComponent(appMatch[1]!) : null

if (isQuickWindow) document.documentElement.dataset.quickWindow = '1'
if (isSkydiveWindow) document.documentElement.dataset.skydiveWindow = '1'
if (standaloneAppId) document.documentElement.dataset.microAppWindow = '1'
if (!document.documentElement.dataset.theme) {
  document.documentElement.dataset.theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isQuickWindow ? (
      <QuickEntryWindow />
    ) : isSkydiveWindow ? (
      <SkydiveWindow />
    ) : standaloneAppId ? (
      <Suspense fallback={null}>
        <ArtifactAppWindow appId={standaloneAppId} />
      </Suspense>
    ) : (
      <App />
    )}
  </StrictMode>,
)
