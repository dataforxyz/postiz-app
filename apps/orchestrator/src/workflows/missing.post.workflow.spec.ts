const mockSearchForMissingThreeHoursPosts = jest.fn();
const mockSleep = jest.fn();
const mockContinueAsNew = jest.fn();
const mockPatched = jest.fn();
const mockWorkflowInfo = jest.fn();

class ContinueAsNewSignal extends Error {
  constructor(public args: unknown[]) {
    super('continueAsNew');
  }
}

jest.mock('@temporalio/workflow', () => ({
  proxyActivities: jest.fn(() => ({
    searchForMissingThreeHoursPosts: (...args: any[]) =>
      mockSearchForMissingThreeHoursPosts(...args),
  })),
  sleep: (...args: any[]) => mockSleep(...args),
  continueAsNew: (...args: any[]) => {
    mockContinueAsNew(...args);
    throw new ContinueAsNewSignal(args);
  },
  patched: (...args: any[]) => mockPatched(...args),
  workflowInfo: () => mockWorkflowInfo(),
}));

import {
  MAX_HISTORY_LENGTH_BEFORE_CONTINUE_AS_NEW,
  MAX_ITERATIONS_BEFORE_CONTINUE_AS_NEW,
  missingPostWorkflow,
} from './missing.post.workflow';

describe('missingPostWorkflow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearchForMissingThreeHoursPosts.mockResolvedValue(undefined);
    mockSleep.mockResolvedValue(undefined);
    mockPatched.mockReturnValue(true);
    mockWorkflowInfo.mockReturnValue({
      continueAsNewSuggested: false,
      historyLength: 10,
    });
  });

  it('continues as new after MAX_ITERATIONS_BEFORE_CONTINUE_AS_NEW sweeps with skipInitialSweep', async () => {
    await expect(missingPostWorkflow()).rejects.toBeInstanceOf(
      ContinueAsNewSignal
    );

    // 1 initial sweep + MAX_ITERATIONS hourly sweeps
    expect(mockSearchForMissingThreeHoursPosts).toHaveBeenCalledTimes(
      1 + MAX_ITERATIONS_BEFORE_CONTINUE_AS_NEW
    );
    expect(mockSleep).toHaveBeenCalledTimes(
      MAX_ITERATIONS_BEFORE_CONTINUE_AS_NEW
    );
    expect(mockPatched).toHaveBeenCalledWith(
      `missing-post-continue-as-new-${MAX_ITERATIONS_BEFORE_CONTINUE_AS_NEW}`
    );
    expect(mockContinueAsNew).toHaveBeenCalledWith({ skipInitialSweep: true });
  });

  it('skips the immediate sweep when continued as new so no double sweep occurs', async () => {
    mockWorkflowInfo.mockReturnValue({
      continueAsNewSuggested: true,
      historyLength: 50,
    });

    await expect(
      missingPostWorkflow({ skipInitialSweep: true })
    ).rejects.toBeInstanceOf(ContinueAsNewSignal);

    expect(mockSleep).toHaveBeenCalledTimes(1);
    expect(mockSleep).toHaveBeenCalledWith('1 hour');
    expect(mockSearchForMissingThreeHoursPosts).toHaveBeenCalledTimes(1);
    expect(mockContinueAsNew).toHaveBeenCalledWith({ skipInitialSweep: true });
  });

  it('continues as new when historyLength reaches the threshold', async () => {
    let calls = 0;
    mockWorkflowInfo.mockImplementation(() => {
      calls += 1;
      return {
        continueAsNewSuggested: false,
        historyLength:
          calls >= 3 ? MAX_HISTORY_LENGTH_BEFORE_CONTINUE_AS_NEW : 100,
      };
    });

    await expect(missingPostWorkflow()).rejects.toBeInstanceOf(
      ContinueAsNewSignal
    );

    expect(mockSleep).toHaveBeenCalledTimes(3);
    expect(mockPatched).toHaveBeenCalledWith('missing-post-continue-as-new-3');
    expect(mockContinueAsNew).toHaveBeenCalledWith({ skipInitialSweep: true });
  });

  it('stays replay-safe for existing long histories until patched returns true', async () => {
    let patchCalls = 0;
    mockWorkflowInfo.mockReturnValue({
      continueAsNewSuggested: true,
      historyLength: 20_555,
    });
    // Simulate replaying 2 historical ticks (patched -> false) then reaching live execution (patched -> true)
    mockPatched.mockImplementation(() => {
      patchCalls += 1;
      return patchCalls >= 3;
    });

    await expect(missingPostWorkflow()).rejects.toBeInstanceOf(
      ContinueAsNewSignal
    );

    expect(mockSleep).toHaveBeenCalledTimes(3);
    expect(mockPatched).toHaveBeenNthCalledWith(
      1,
      'missing-post-continue-as-new-1'
    );
    expect(mockPatched).toHaveBeenNthCalledWith(
      2,
      'missing-post-continue-as-new-2'
    );
    expect(mockPatched).toHaveBeenNthCalledWith(
      3,
      'missing-post-continue-as-new-3'
    );
    expect(mockContinueAsNew).toHaveBeenCalledTimes(1);
    expect(mockContinueAsNew).toHaveBeenCalledWith({ skipInitialSweep: true });
  });
});
