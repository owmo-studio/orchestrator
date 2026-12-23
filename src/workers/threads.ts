// Import this first. Node runs file calls and name lookups on 4 threads unless this is set before the first one.
// A few calls that hang on a network drive would use up all 4, and stop calls to the local disk as well.
process.env.UV_THREADPOOL_SIZE ??= '32';
