import { useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SparkApi } from './api/client';
import { ApiError } from './api/errors';
import { lazyPage } from './components/LazyPage';
import { LoadingState } from './components/StateBlocks';
import { ApiProvider } from './context/ApiContext';
import { AuthProvider, useAuth } from './context/AuthContext';
import { OrganizationEventsProvider } from './context/OrganizationEventsContext';
import { ToastProvider } from './context/ToastContext';
import { DesktopPairPage } from './pages/DesktopPairPage';
import { ExtensionPairPage } from './pages/ExtensionPairPage';
import { resolveSafeRedirectPath } from './lib/devicePair';
import { LoginPage } from './pages/LoginPage';
import { RegisterPage } from './pages/RegisterPage';
import { ResetPasswordPage } from './pages/ResetPasswordPage';
import { initAppearance } from './lib/appearance';
import { useRouteScroll } from './lib/routeScroll';
import { useMobileSystemBack } from './lib/mobileBack';

const Workspace = lazyPage(() => import('./Workspace'));

function AuthenticatedShell() {
  const { user, isLoading } = useAuth();
  if (isLoading) {
    return (
      <div className="sp-auth-page">
        <div className="sp-auth-loading">
          <LoadingState message="正在恢复登录会话…" />
        </div>
      </div>
    );
  }
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  // The session verifier must already be listening if another tab changes
  // accounts while the workspace module is still downloading.
  return (
    <OrganizationEventsProvider key={user.id}>
      <Workspace />
    </OrganizationEventsProvider>
  );
}

function PublicOnly({ children }: { children: ReactNode }) {
  const { user, isLoading } = useAuth();
  const location = useLocation();
  if (isLoading) {
    return (
      <div className="sp-auth-page">
        <div className="sp-auth-loading">
          <LoadingState message="正在检查登录状态…" />
        </div>
      </div>
    );
  }
  if (user) {
    const target = resolveSafeRedirectPath(
      (location.state as { from?: unknown } | null)?.from,
      '/inbox',
    );
    return <Navigate to={target} replace />;
  }
  return <>{children}</>;
}

export function AppRoutes() {
  const { user } = useAuth();
  useRouteScroll(user?.id);
  return (
    <Routes>
      <Route
        path="/login"
        element={
          <PublicOnly>
            <LoginPage />
          </PublicOnly>
        }
      />
      <Route
        path="/register"
        element={
          <PublicOnly>
            <RegisterPage />
          </PublicOnly>
        }
      />
      <Route
        path="/reset-password"
        element={
          <PublicOnly>
            <ResetPasswordPage />
          </PublicOnly>
        }
      />
      <Route path="/extension/pair" element={<ExtensionPairPage />} />
      <Route path="/desktop/pair" element={<DesktopPairPage />} />

      <Route path="/" element={<Navigate to="/inbox" replace />} />
      <Route path="*" element={<AuthenticatedShell />} />
    </Routes>
  );
}

export function createAppQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failureCount, error) => {
          if (error instanceof DOMException && error.name === 'AbortError') return false;
          if (
            error instanceof ApiError &&
            (error.status === 401 || error.status === 403 || error.status === 404)
          ) {
            return false;
          }
          return failureCount < 1;
        },
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
}

export function AppProviders({
  api,
  children,
}: {
  api?: SparkApi;
  children: ReactNode;
}) {
  const [queryClient] = useState(() => createAppQueryClient());
  useMobileSystemBack();
  useEffect(() => {
    initAppearance();
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <ApiProvider api={api}>
        <ToastProvider>
          <AuthProvider>{children}</AuthProvider>
        </ToastProvider>
      </ApiProvider>
    </QueryClientProvider>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppProviders>
        <AppRoutes />
      </AppProviders>
    </BrowserRouter>
  );
}
