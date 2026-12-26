import {useState} from 'react';
import type {Connection} from '../shared/api';
import {api, messageOf} from './api';
import {Dialog} from './Dialog';

interface Props {
    connection: Connection;
    onClose: () => void;
    onChosen: (connection: Connection) => void;
}

export function ServerDialog({connection, onClose, onChosen}: Props) {
    const [address, setAddress] = useState(connection.address ?? '');
    const [error, setError] = useState<string>();
    const choose = () =>
        api.setAddress(address).then(onChosen, (err: unknown) => {
            setError(messageOf(err));
        });
    return (
        <Dialog title="Choose the server" confirm="Connect" dismiss="Not now" onClose={onClose} onConfirm={() => void choose()}>
            <label className="flex flex-col gap-1.5">
                The address of your production Temporal server
                <input
                    autoFocus
                    className="field py-1.5 text-sm"
                    placeholder="my-server.local:7233"
                    value={address}
                    onChange={event => setAddress(event.target.value)}
                />
            </label>
            {error && (
                <p role="alert" className="text-red-300">
                    {error}
                </p>
            )}
        </Dialog>
    );
}
