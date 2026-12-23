import {isPlainObject} from '../common/helpers';

export function isWholeNumber(value: unknown, minimum: number): value is number {
    return Number.isSafeInteger(value) && (value as number) >= minimum;
}

// Reads one group of settings, and collects problems instead of stopping at the first.
export class Settings {
    readonly #values: Record<string, unknown>;
    readonly #known = new Set<string>();

    readonly problems: Array<string>;

    constructor(
        data: unknown,
        readonly name: string,
        problems: Array<string>,
    ) {
        this.#values = isPlainObject(data) ? data : {};
        // Reported once, instead of again for each setting inside it.
        this.problems = isPlainObject(data) ? problems : [];
        if (!isPlainObject(data))
            problems.push(name ? `"${name}" ${data === undefined ? 'is missing' : 'must be a group of settings in { }'}` : 'A job must be a JSON object');
    }

    isList(key: string): boolean {
        return Array.isArray(this.#values[key]);
    }

    has(key: string): boolean {
        this.#known.add(key);
        return this.#values[key] !== undefined;
    }

    text(key: string): string {
        return this.#read(key, value => typeof value === 'string' && value.trim() !== '', 'must be a text') ?? '';
    }

    number(key: string, fallback?: number): number {
        return this.#read(key, value => Number.isFinite(value) && (value as number) > 0, 'must be a number above zero', fallback) ?? 1;
    }

    whole(key: string, minimum: number, fallback?: number, maximum = Infinity): number {
        const rule = `must be a whole number, ${maximum === Infinity ? `${minimum} or more` : `from ${minimum} to ${maximum}`}`;
        return this.#read(key, value => isWholeNumber(value, minimum) && value <= maximum, rule, fallback) ?? minimum;
    }

    flag(key: string, fallback: boolean): boolean {
        return this.#read(key, value => typeof value === 'boolean', 'must be true or false', fallback) ?? fallback;
    }

    list(key: string): Array<unknown> {
        return this.#read(key, value => Array.isArray(value), 'must be a list in [ ]') ?? [];
    }

    // Texts by name.
    texts(key: string): Record<string, string> {
        const isTexts = (value: unknown) => isPlainObject(value) && Object.values(value).every(text => typeof text === 'string');
        return this.#read(key, isTexts, 'must be a group of texts in { }') ?? {};
    }

    choice<T extends string>(key: string, options: ReadonlyArray<T>, fallback?: T): T {
        return this.#read(key, value => options.includes(value as T), `must be ${options.map(option => `"${option}"`).join(' or ')}`, fallback) ?? options[0];
    }

    group(key: string): Settings {
        this.#known.add(key);
        return new Settings(this.#values[key], this.name ? `${this.name}.${key}` : key, this.problems);
    }

    rejectOthers(): void {
        for (const key of Object.keys(this.#values).filter(key => !this.#known.has(key))) {
            const reason = /pool|run|attempt|retr/i.test(key) ? '. The pool size and the waits after a failure are the same for every job' : '';
            this.problems.push(`"${this.name ? `${this.name}.` : ''}${key}" is not a job setting${reason}`);
        }
    }

    #read<T>(key: string, isValid: (value: unknown) => boolean, rule: string, fallback?: T): T | undefined {
        this.#known.add(key);
        const value = this.#values[key];
        if (value === undefined && fallback !== undefined) return fallback;
        if (isValid(value)) return value as T;
        this.problems.push(`"${this.name ? `${this.name}.` : ''}${key}" ${value === undefined ? 'is missing' : rule}`);
        return undefined;
    }
}
