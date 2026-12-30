import {contextBridge, ipcRenderer} from 'electron';
import {API_METHODS, CHANGE_SERVER, CHANNEL} from '../shared/api';

contextBridge.exposeInMainWorld('orchestrator', {
    methods: Object.fromEntries(API_METHODS.map(method => [method, (...args: Array<unknown>) => ipcRenderer.invoke(CHANNEL, method, ...args)])),
    onChangeServer: (listener: () => void) => {
        ipcRenderer.on(CHANGE_SERVER, () => listener());
    },
});
