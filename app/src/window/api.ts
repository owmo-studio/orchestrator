import type {Answer, Api} from '../shared/api';

declare global {
    interface Window {
        orchestrator: {
            methods: Record<string, (...args: Array<unknown>) => Promise<Answer>>;
            onChangeServer: (listener: () => void) => void;
        };
    }
}

// Turns answers from the main process back into values and errors.
export const api = new Proxy({} as Api, {
    get:
        (_, method: string) =>
        async (...args: Array<unknown>) => {
            const answer = await window.orchestrator.methods[method](...args);
            if (!answer.ok) throw new Error(answer.message);
            return answer.value;
        },
});

export function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
