import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import './styles.css';
import './ux.css';
import App from './App';
import { api, type AppConfig } from './lib/api';
import { ChainsProvider, prepareConfig } from './lib/chains';
import { setTestWallet } from './components/RoleSwitch';

/**
 * Where the router's paths start. The app is served under /app, except the Stellar Hacks entry, which the Worker
 * serves at /stellar (the same build): there the routes (/stellar, /stellar/issue, /stellar/note/:id) start at the root.
 */
const routerBase = () =>
  /^\/stellar(\/|$)/.test(window.location.pathname)
    ? undefined
    : import.meta.env.BASE_URL.replace(/\/$/, '') || undefined;

const root = createRoot(document.getElementById('root')!);

async function boot() {
  let config: AppConfig;
  try {
    config = prepareConfig(await api.config());
  } catch (e) {
    root.render(
      <main className="page">
        <div className="empty">
          <strong>Cannot reach the notes.markets API.</strong>
          <span className="small">{e instanceof Error ? e.message : String(e)}</span>
        </div>
      </main>,
    );
    return;
  }
  // Before any engine is deployed the API serves no chain: wagmi needs at least one, so say so.
  if (!config.chains.some((c) => c.family === 'evm' && c.chainId)) {
    root.render(
      <main className="page">
        <div className="empty">
          <strong>notes.markets is being deployed to Robinhood Chain and Base testnets.</strong>
          <span className="small">
            The new contracts are being deployed: the app opens here as soon as they are live.
          </span>
        </div>
      </main>,
    );
    return;
  }
  // Dev builds only: a test wallet on the first chain (a local anvil fork), signing with anvil's public test keys.
  if (import.meta.env.VITE_TEST_WALLET === '1' && config.chains[0]?.chainId) {
    const { installTestWallet } = await import('./lib/testWallet');
    setTestWallet(installTestWallet(config.chains[0].chainId, config.chains[0].rpc));
  }
  root.render(
    <StrictMode>
      <ChainsProvider config={config}>
        <BrowserRouter basename={routerBase()}>
          <App />
        </BrowserRouter>
      </ChainsProvider>
    </StrictMode>,
  );
}
void boot();
