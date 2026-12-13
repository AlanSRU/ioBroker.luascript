/*
 * Lua scripts editor tab. Forked from the ioBroker.python editor tab
 * (https://github.com/ioBroker/ioBroker.python, MIT, (c) 2026 Denis Haev); see ../LICENSE.
 */
import { createRoot } from 'react-dom/client';

import App from './App';
import pkg from '../package.json';
import { ADAPTER } from './engine';

// GenericApp reads this to know which adapter it belongs to.
(window as unknown as { adapterName: string }).adapterName = ADAPTER;

const container = document.getElementById('root');
if (container) {
    createRoot(container).render(<App version={pkg.version} />);
}
