import {StrictMode, useState} from 'react';
import {createRoot} from 'react-dom/client';
import type {Connection} from '../shared/api';
import {api} from './api';
import {App} from './App';
import './styles.css';

function Root({initial}: {initial: Connection}) {
    const [connection, setConnection] = useState(initial);
    // Nothing from one server may show under another.
    return <App key={connection.address} connection={connection} onConnection={setConnection} />;
}

void api.getConnection().then(connection => {
    createRoot(document.getElementById('root')!).render(
        <StrictMode>
            <Root initial={connection} />
        </StrictMode>,
    );
});
