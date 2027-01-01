import React from 'react'
import ReactDOM from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './styles/base.css'
import './styles/main-window.css'
import './styles/home.css'
import './styles/readers.css'
import './styles/inspector.css'
import './styles/overlays.css'
import './styles/settings.css'
import './styles/agent.css'
import './styles/practice.css'
import './styles/motion.css'
import { AppProvider } from './app/context'
import { MainWindow } from './main-window/MainWindow'
import { SettingsWindow } from './settings/SettingsWindow'
import { WritingWindow } from './windows/WritingWindow'
import { AboutWindow } from './windows/AboutWindow'
import { AgentWindow } from './windows/AgentWindow'
import { ArtifactsWindow } from './windows/ArtifactsWindow'

const route = window.freddie.route

function Root(): JSX.Element {
  switch (route.kind) {
    case 'settings':
      return <SettingsWindow />
    case 'writing':
      return <WritingWindow />
    case 'about':
      return <AboutWindow />
    case 'agent':
      return <AgentWindow />
    case 'artifacts':
      return <ArtifactsWindow />
    default:
      return <MainWindow />
  }
}

document.documentElement.dataset.window = route.kind
// Like a native control, the selected segment turns gray while the window is inactive.
window.addEventListener('blur', () => document.body.classList.add('window-inactive'))
window.addEventListener('focus', () => document.body.classList.remove('window-inactive'))

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppProvider>
      <Root />
    </AppProvider>
  </React.StrictMode>
)
