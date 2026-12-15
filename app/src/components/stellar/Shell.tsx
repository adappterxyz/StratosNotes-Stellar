import type { ReactNode } from 'react';
import { Link, NavLink } from 'react-router-dom';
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
      {children}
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
