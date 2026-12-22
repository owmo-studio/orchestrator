// A job definition with everything filled in. Override what a test is about.
function defineJob(overrides = {}) {
    return {
        name: 'test',
        priority: 'normal',
        captureType: 'capture',
        outputPath: '/out/job',
        createOutputDirectory: false,
        seeds: ['a'],
        sequence: {ranges: [{start: 1, end: 3}], fps: 24, padding: 4, perSeedDirectory: false},
        width: 640,
        height: 480,
        frameTimeLimit: 60000,
        renderer: {type: 'browser', url: 'https://art.test', devicePixelRatio: 1},
        ...overrides,
    };
}

module.exports = {defineJob};
