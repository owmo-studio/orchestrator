import fs from 'fs';
import path from 'path';

// This Orchestrator's version, from package.json.
export const VERSION: string = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8')).version;
