import { COIN_CONFIGS } from '@bcpros/abcpay-models';
import type { SupportedCoin } from '@bcpros/abcpay-models';

export function AbcPayLogo({ className = '' }: { className?: string }) {
  return (
    <div className={`flex items-center gap-2.5 ${className}`}>
      <img src="/abcpay-logo.svg" alt="AbcPay" className="w-8 h-8 shrink-0" />
      <img src="/abcpay-text.svg" alt="AbcPay" className="h-4 w-auto" />
    </div>
  );
}

export function CoinIcon({
  coin,
  className = 'w-5 h-5'
}: {
  coin: SupportedCoin;
  className?: string;
}) {
  return (
    <img
      src={`/currencies/${coin}.svg`}
      alt={COIN_CONFIGS[coin].name}
      className={`${coin === 'xpi' ? '' : 'rounded-full'} shrink-0 ${className}`}
    />
  );
}

export function CoinBadge({ coin }: { coin: SupportedCoin }) {
  const config = COIN_CONFIGS[coin];
  return (
    <span
      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium"
      style={{ backgroundColor: config.backgroundColor + '33', color: config.coinColor }}
    >
      <CoinIcon coin={coin} className="w-3.5 h-3.5" />
      {config.unitName}
    </span>
  );
}

export function MultisigBadge({ m, n }: { m: number; n: number }) {
  if (n <= 1) return null;
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-purple-500/20 text-purple-300">
      {m}-of-{n}
    </span>
  );
}

export function EyeToggle({ show, onToggle }: { show: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="p-1 text-[var(--abcpay-muted)] hover:text-white transition-colors"
      aria-label={show ? 'Hide balance' : 'Show balance'}
    >
      {show ? (
        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
          />
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
          />
        </svg>
      ) : (
        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21"
          />
        </svg>
      )}
    </button>
  );
}

import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation } from 'react-router-dom';

type AppTab = 'home' | 'scan' | 'settings';

function activeTab(pathname: string): AppTab {
  if (pathname.startsWith('/settings') || pathname.startsWith('/restore')) return 'settings';
  if (pathname.startsWith('/scan')) return 'scan';
  return 'home';
}

export function TabBar() {
  const location = useLocation();
  const tab = activeTab(location.pathname);
  const tabs: { id: AppTab; icon: string; label: string; to: string }[] = [
    { id: 'home', icon: 'home', label: 'Home', to: '/' },
    { id: 'scan', icon: 'scan', label: 'Scan', to: '/scan' },
    { id: 'settings', icon: 'settings', label: 'Settings', to: '/settings' }
  ];

  const nav = (
    <nav className="glass-nav" aria-label="Main">
      <div className={`glass-nav-shell glass-nav-shell--${tab}`}>
        <span className="glass-nav-blob" aria-hidden="true" />
        {tabs.map(item => (
          <Link
            key={item.to}
            to={item.to}
            className={`glass-nav-btn${tab === item.id ? ' is-active' : ''}`}
            aria-current={tab === item.id ? 'page' : undefined}
          >
            <TabIcon name={item.icon} />
            <span>{item.label}</span>
          </Link>
        ))}
      </div>
    </nav>
  );

  /* Body portal: iOS treats position:fixed inside #root as in-flow when a
     descendant uses backdrop-filter (same fix as WLotus). */
  return createPortal(nav, document.body);
}

function TabIcon({ name }: { name: string }) {
  const icons: Record<string, ReactNode> = {
    home: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"
        />
      </svg>
    ),
    scan: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm12 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 20h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z"
        />
      </svg>
    ),
    wallet: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"
        />
      </svg>
    ),
    settings: (
      <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
        />
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
      </svg>
    )
  };
  return <>{icons[name]}</>;
}
