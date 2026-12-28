import {
  continueAsNew,
  patched,
  proxyActivities,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import { PostActivity } from '@gitroom/orchestrator/activities/post.activity';

const { searchForMissingThreeHoursPosts } = proxyActivities<PostActivity>({
  startToCloseTimeout: '10 minute',
  retry: {
    maximumAttempts: 3,
    backoffCoefficient: 1,
    initialInterval: '2 minutes',
  },
});

export interface MissingPostWorkflowOptions {
  skipInitialSweep?: boolean;
}

export const MAX_ITERATIONS_BEFORE_CONTINUE_AS_NEW = 100;
export const MAX_HISTORY_LENGTH_BEFORE_CONTINUE_AS_NEW = 1000;

export async function missingPostWorkflow(
  options?: MissingPostWorkflowOptions
): Promise<never> {
  if (!options?.skipInitialSweep) {
    await searchForMissingThreeHoursPosts();
  }

  let iterations = 0;
  while (true) {
    await sleep('1 hour');
    await searchForMissingThreeHoursPosts();
    iterations += 1;

    const info = workflowInfo();
    if (
      (info.continueAsNewSuggested ||
        info.historyLength >= MAX_HISTORY_LENGTH_BEFORE_CONTINUE_AS_NEW ||
        iterations >= MAX_ITERATIONS_BEFORE_CONTINUE_AS_NEW) &&
      patched(`missing-post-continue-as-new-${iterations}`)
    ) {
      await continueAsNew<typeof missingPostWorkflow>({
        skipInitialSweep: true,
      });
    }
  }
}
