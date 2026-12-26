// Jobs and tasks as Orchestrator describes them. Override what a test is about.
const NOW = new Date('2026-12-31T12:00:00Z');
const secondsAgo = seconds => new Date(NOW.getTime() - seconds * 1000).toISOString();

const counts = overrides => ({total: 0, waiting: 0, active: 0, failing: 0, skipped: 0, done: 0, ...overrides});

const makeJob = overrides => ({
    id: 'j1',
    name: 'Study',
    status: 'running',
    paused: false,
    priority: 'normal',
    tag: 'general',
    version: '0.0.0',
    outputPath: '/drive/project/study',
    submittedAt: secondsAgo(3600),
    finishedAt: null,
    sequenceCount: 1,
    frames: counts({total: 5}),
    failingTasks: 0,
    ...overrides,
});

const makeTask = overrides => ({
    id: `s${overrides.sequence ?? 1}-f${overrides.frame}`,
    kind: 'execute',
    label: `sequence 1 frame ${overrides.frame}`,
    sequence: 1,
    frame: null,
    seed: 'a',
    state: 'waiting',
    failures: 0,
    error: null,
    machine: null,
    startedAt: null,
    finishedAt: null,
    retryAt: null,
    outputPath: null,
    waitingFor: null,
    ...overrides,
});

const makeDetails = (job, overrides) => ({
    ...job,
    definition: {sequence: {frames: '1-5', fps: 24, padding: 4, perSeedDirectory: false}},
    sequences: [{sequence: 1, seed: 'a', outputPath: job.outputPath, status: 'running', frames: job.frames}],
    failing: [],
    active: [],
    skipped: [],
    ...overrides,
});

module.exports = {counts, makeDetails, makeJob, makeTask, NOW, secondsAgo};
