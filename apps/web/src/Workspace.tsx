import { Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { lazyPage } from './components/LazyPage';
import { GalleryPage } from './pages/GalleryPage';
import { isGalleryRoute } from './lib/androidWorkspace';
import { AppShell } from './components/AppShell';
import { ReadingPaneHost } from './components/ReadingPane';
import { FollowUpProvider } from './context/FollowUpContext';
import { OrganizationEventsProvider } from './context/OrganizationEventsContext';
import { CollectionDetailPage } from './pages/CollectionDetailPage';
import { CollectionsPage } from './pages/CollectionsPage';
import { InboxPage } from './pages/InboxPage';
import { ProjectDetailPage } from './pages/ProjectDetailPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { TrashPage } from './pages/TrashPage';
import { TriagePage } from './pages/TriagePage';
import { UnclassifiedPage } from './pages/UnclassifiedPage';

const AdminPage = lazyPage(async () => ({ default: (await import('./pages/AdminPage')).AdminPage }));
const SettingsPage = lazyPage(async () => ({ default: (await import('./pages/SettingsPage')).SettingsPage }));

function CollectionDetailRoute() {
  const { id } = useParams();
  return <CollectionDetailPage key={id} />;
}

function ProjectDetailRoute() {
  const { id } = useParams();
  return <ProjectDetailPage key={id} />;
}

function InboxRoute() {
  const { pathname, search } = useLocation();
  return isGalleryRoute(pathname, search) ? <GalleryPage /> : <ReadingPaneHost><InboxPage /></ReadingPaneHost>;
}

export default function Workspace() {
  const location = useLocation();
  return (
    <OrganizationEventsProvider>
      <FollowUpProvider>
        <AppShell wide={location.pathname.startsWith('/admin')}>
          <Routes>
            <Route path="/inbox" element={<InboxRoute />} />
            <Route path="/projects" element={<ProjectsPage />} />
            <Route path="/projects/:id" element={<ReadingPaneHost><ProjectDetailRoute /></ReadingPaneHost>} />
            <Route path="/collections" element={<ReadingPaneHost><CollectionsPage /></ReadingPaneHost>} />
            <Route path="/unclassified" element={<UnclassifiedPage />} />
            <Route path="/unclassified/triage" element={<TriagePage />} />
            <Route path="/collections/:id" element={<CollectionDetailRoute />} />
            <Route path="/trash" element={<TrashPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/admin" element={<AdminPage />} />
            <Route path="*" element={<Navigate to="/inbox" replace />} />
          </Routes>
        </AppShell>
      </FollowUpProvider>
    </OrganizationEventsProvider>
  );
}
