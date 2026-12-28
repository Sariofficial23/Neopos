import { createRoot } from 'react-dom/client'
import { Phone } from './Phone'
import './phone.css'

document.title = 'NeoPos'
createRoot(document.getElementById('root')!).render(<Phone />)
