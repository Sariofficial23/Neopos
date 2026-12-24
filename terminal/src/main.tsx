import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app'
import { ClockGuard } from './ClockGuard'
import { installTapSound } from './tap'
import './styles.css'
import './clopos.css'
import './clopos-extra.css'
import './clopos-pay.css'
import './brand.css'
import './clients.css'

installTapSound()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ClockGuard>
      <App />
    </ClockGuard>
  </StrictMode>,
)
