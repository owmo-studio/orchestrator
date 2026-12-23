export type Environment = 'production' | 'test';

// The plain commands set NODE_ENV to "production", and the ones that end in ":test" set it to "test".
// Without either, such as when a file is run directly, it's a test, so nothing reaches production by accident.
export function getEnvironment(env: NodeJS.ProcessEnv = process.env): Environment {
    return env.NODE_ENV === 'production' ? 'production' : 'test';
}
