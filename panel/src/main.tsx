import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { AdminApp } from './admin/Admin'
import './index.css'
import { ClockGuard } from './ClockGuard'
import { I18nProvider, useI18n } from './i18n'
import { Layout } from './Layout'
import { CustomersPage } from './pages/Customers'
import { HallsPage } from './pages/Halls'
import { Login } from './pages/Login'
import { OFFLINE } from './offline'
import { InternetPage } from './pages/Internet'
import { MenuPage } from './pages/Menu'
import { SettingsPage } from './pages/Settings'
import { SubscriptionPage } from './pages/Subscription'
import { SuppliesPage } from './pages/Supplies'
import { TerminalsPage } from './pages/Terminals'
import { ReceiptsPage } from './pages/Receipts'
import { ReceiptTemplatePage } from './pages/ReceiptTemplate'
import { ReportsPage, TodayTiles } from './pages/Reports'
import { RolesPage } from './pages/Roles'
import { StaffPage } from './pages/Staff'
import { SessionProvider, useSession } from './session'
import { TgApp } from './tg/Tg'

function Dashboard() {
  const { t } = useI18n()
  const { me, can } = useSession()
  return (
    <div className="mx-auto max-w-5xl">
      <h1 className="text-2xl font-semibold">
        {t('welcome')}, {me?.user.name}
      </h1>
      <div className="mt-6">{can('reports.view') ? <TodayTiles /> : <p className="text-sm text-slate-600">{t('dashboardHint')}</p>}</div>
    </div>
  )
}

function App() {
  const { me, loading } = useSession()
  const { t } = useI18n()
  if (loading) return <div className="p-8 text-sm text-slate-500">{t('loading')}</div>
  if (!me) return <Login />
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Dashboard />} />
        <Route path="menu" element={<MenuPage />} />
        <Route path="halls" element={<HallsPage />} />
        <Route path="receipts" element={<ReceiptsPage />} />
        <Route path="reports" element={<ReportsPage />} />
        <Route path="customers" element={<CustomersPage />} />
        <Route path="staff" element={<StaffPage />} />
        <Route path="roles" element={<RolesPage />} />
        <Route path="supplies" element={<SuppliesPage />} />
        <Route path="terminals" element={<TerminalsPage />} />
        <Route path="receipt-template" element={<ReceiptTemplatePage />} />
        <Route path="settings" element={<SettingsPage />} />
        {OFFLINE && me.user.role.isOwner && <Route path="internet" element={<InternetPage />} />}
        {!OFFLINE && <Route path="subscription" element={<SubscriptionPage />} />}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      {/* Админ-панель NeoPos живёт отдельно от панели бренда: свой вход и свой токен. */}
      {window.location.pathname.replace(/\/+$/, '') === '/admin' ? (
        <AdminApp />
      ) : window.location.pathname.replace(/\/+$/, '') === '/tg' ? (
        // Мини-приложение Telegram: тот же вход, экран отчётов для телефона.
        <SessionProvider>
          <TgApp />
        </SessionProvider>
      ) : (
        <ClockGuard>
          <SessionProvider>
            <BrowserRouter basename={import.meta.env.BASE_URL}>
              <App />
            </BrowserRouter>
          </SessionProvider>
        </ClockGuard>
      )}
    </I18nProvider>
  </StrictMode>,
)
