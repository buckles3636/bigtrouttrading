import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { api } from './client';
import { applySettings } from './settings';
import './style.css';

const root = createRoot(document.getElementById('root')!);

async function start() {
  try {
    applySettings(await api('config'));
  } catch (e) {
    root.render(
      <div className="notice error" role="alert">
        {(e as Error).message}
        <button onClick={() => void start()}>Retry</button>
      </div>,
    );
    return;
  }
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
void start();
