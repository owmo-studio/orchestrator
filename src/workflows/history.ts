import {workflowInfo} from '@temporalio/workflow';
import {MAX_HISTORY_EVENTS} from '../constants';

// Whether the workflow should continue in a new run. Temporal also suggests it when the history takes up too much space.
export function isHistoryLong(): boolean {
    const {continueAsNewSuggested, historyLength} = workflowInfo();
    return continueAsNewSuggested || historyLength >= MAX_HISTORY_EVENTS;
}
