import { OFFLINE } from './offline'

// Телефон официанта открывает /phone: у него свои экраны и свои стили, касса к ним не подмешивается.
void (OFFLINE && /^\/phone(\/|$)/.test(window.location.pathname) ? import('./phone/main') : import('./kassa'))
