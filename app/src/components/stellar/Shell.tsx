import { Component, type ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { LayoutGrid, PenTool } from 'lucide-react';
import { CURRENT, EXPLORER } from '../../stellar/config';

/**
 * The Stellar pages' own frame: a standalone hackathon entry (Stellar Hacks), so none of the main product's sections
 * (Marketplace, Issue, Portfolio, Assets, Alerts), its EVM wallet button or its testnet list. The same app bar and
 * footer styles as the main product, with Stellar's two sections: the notes and issuing one.
 */
export function StellarShell({ brand, children }: { brand: ReactNode; children: ReactNode }) {
  return (
    <>
      <header className="appbar" data-stellar-shell>
        <div className="appbar-row">
          <Link to="/stellar" className="brand" aria-label="Notes on Stellar">
            {brand}
          </Link>
          <nav className="seg main-nav" aria-label="Sections">
            <NavLink to="/stellar" end>
              <LayoutGrid className="i" />
              Notes
            </NavLink>
            <NavLink to="/stellar/issue">
              <PenTool className="i" />
              Issue a note
            </NavLink>
          </nav>
          <div className="right">
            <span className="net-dot" title="Stellar testnet: test money only.">
              <span className="dot" />
              Stellar testnet
            </span>
          </div>
        </div>
      </header>
      <PageGuard>{children}</PageGuard>
      <footer className="foot">
        <span>Structured notes on Stellar: Stellar testnet, test money only, and the contract is not audited.</span>
        <a href={`${EXPLORER}/contract/${CURRENT}`} target="_blank" rel="noreferrer">
          Contract on Stellar testnet
        </a>
        <a href="https://github.com/adappterxyz/StratosNotes-Stellar" target="_blank" rel="noreferrer">
          Source on GitHub
        </a>
      </footer>
    </>
  );
}

/** A page that throws while rendering shows what went wrong (and a reload) instead of a blank screen. */
function PageGuard({ children }: { children: ReactNode }) {
  const { pathname, search } = useLocation();
  return <Guard key={pathname + search}>{children}</Guard>;
}

class Guard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    console.error('Stellar page failed to render:', error);
  }
  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <main className="page stack gap-12" data-page-error>
        <h1>This page failed to load</h1>
        <p className="muted m-0">
          The error was: <code>{error.message || String(error)}</code>
        </p>
        <div className="row gap-8">
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            Reload
          </button>
          <Link className="btn" to="/stellar" reloadDocument>
            All notes
          </Link>
        </div>
      </main>
    );
  }
}
