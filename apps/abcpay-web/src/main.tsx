import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { VaultProvider, useVault } from './context/VaultContext';
import { WalletProvider } from './context/WalletContext';
import { NotificationProvider } from './context/NotificationContext';
import { VaultLockScreen } from './components/VaultLockScreen';
import './index.css';

function VaultGate({ children }: { children: ReactNode }) {
  const { vaultEnabled, unlocked } = useVault();
  if (vaultEnabled && !unlocked) {
    return <VaultLockScreen />;
  }
  return <>{children}</>;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <VaultProvider>
        <VaultGate>
          <WalletProvider>
            <NotificationProvider>
              <App />
            </NotificationProvider>
          </WalletProvider>
        </VaultGate>
      </VaultProvider>
    </BrowserRouter>
  </StrictMode>
);
