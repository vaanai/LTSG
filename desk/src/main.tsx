import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { applyTheme } from './lib/theme';
import './styles.css';

applyTheme();

async function boot(): Promise<void> {
  // The demo build answers the API in the page. VITE_DEMO is replaced at build
  // time, so in the normal build this branch (and the fake box) is dropped.
  if (import.meta.env.VITE_DEMO === '1') {
    const { installDemo } = await import('./demo/install');
    installDemo();
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary where="the desk">
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
}

void boot();
