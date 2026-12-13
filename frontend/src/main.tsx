import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Self-hosted, no CDN: Instrument Sans (UI/body), Alata (Latin headings), Spline Sans Mono (identifiers).
// Latin subsets only — Vazirmatn keeps serving every Persian glyph, per-character fallback does the rest.
import '@fontsource-variable/instrument-sans/index.css';
import '@fontsource/alata/latin-400.css';
import '@fontsource/spline-sans-mono/latin-400.css';
import '@fontsource/spline-sans-mono/latin-500.css';
import '@fontsource/vazirmatn/400.css';
import '@fontsource/vazirmatn/500.css';
import '@fontsource/vazirmatn/700.css';
import './index.css';
import { App } from './App';
import { applyDir } from './lib/i18n';
applyDir();

try {
  const t = localStorage.getItem('arshia-theme') || 'dark';
  document.documentElement.classList.toggle('dark', t === 'dark');
} catch {
  /* ignore */
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
