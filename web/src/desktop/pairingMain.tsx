import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './desktop.css';
import { PairingWindow } from './PairingWindow';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PairingWindow />
  </StrictMode>,
);
