import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { initAppearance } from './lib/appearance';
import { isAndroidWorkspace } from './lib/androidWorkspace';
import './styles/tokens.css';
import './styles/global.css';
import './styles/revisit.css';
import './styles/capture.css';
import './styles/android-workspace.css';
import './styles/android-gallery.css';

// Apply palette and light/dark mode before the first paint to avoid a flash of the default theme.
if (isAndroidWorkspace) {
  document.documentElement.setAttribute('data-android-workspace', '');
  document.title = '灵光';
}
initAppearance();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
