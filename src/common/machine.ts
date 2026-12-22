import os from 'os';
import {withoutSuffix} from './identity';

export function getMachineName(): string {
    return withoutSuffix(os.hostname());
}
