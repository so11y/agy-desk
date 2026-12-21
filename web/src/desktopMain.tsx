import { createRoot } from 'react-dom/client';
import './styles/desktop.css';
import { DesktopApp } from './desktop/DesktopApp';

createRoot(document.getElementById('root')!).render(<DesktopApp />);
