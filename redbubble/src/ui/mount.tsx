import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyTheme } from './theme';

export function mount(app: ReactNode): void {
  // Before the first paint, so a dark page does not flash white.
  applyTheme();
  const root = document.getElementById('root');
  if (root) createRoot(root).render(<StrictMode>{app}</StrictMode>);
}
