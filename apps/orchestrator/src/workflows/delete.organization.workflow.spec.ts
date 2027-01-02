const mockStop = jest.fn();
const mockCancel = jest.fn();
const mockDelete = jest.fn();
const mockOverwrite = jest.fn();
const mockRemovePayments = jest.fn();
const mockReport = jest.fn();

jest.mock('@temporalio/workflow', () => ({
  ...jest.requireActual('@temporalio/common'),
  proxyActivities: () => ({
    stopOrganizationWorkflows: mockStop,
    cancelOrganizationSubscriptions: mockCancel,
    deleteOrganizationMedia: mockDelete,
    deleteOrganizationPostFiles: mockDelete,
    deleteOrganizationErrorFiles: mockDelete,
    deleteOrganizationClippingFiles: mockDelete,
    overwriteOrganizationData: mockOverwrite,
    removeOrganizationPaymentMethods: mockRemovePayments,
    reportOrganizationDeletionIncomplete: mockReport,
  }),
  sleep: jest.fn(),
}));

import { deleteOrganizationWorkflow } from './delete.organization.workflow';

describe('deleteOrganizationWorkflow', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockStop.mockResolvedValue(0);
    mockDelete.mockResolvedValue({ cursor: null, failed: 0 });
    mockOverwrite.mockResolvedValue(true);
  });

  it('stops before deleting anything when a writer never finishes', async () => {
    mockStop.mockResolvedValue(1);
    await expect(
      deleteOrganizationWorkflow({ organizationId: 'own' })
    ).rejects.toThrow('still busy');
    expect(mockCancel).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockOverwrite).not.toHaveBeenCalled();
    expect(mockRemovePayments).not.toHaveBeenCalled();
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it('retains billing references when an old cancellation cannot be confirmed', async () => {
    mockCancel.mockRejectedValueOnce(new Error('billing unavailable'));
    await expect(
      deleteOrganizationWorkflow({ organizationId: 'own' })
    ).rejects.toThrow('billing unavailable');
    expect(mockCancel).toHaveBeenCalledWith('own');
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockOverwrite).not.toHaveBeenCalled();
    expect(mockRemovePayments).not.toHaveBeenCalled();
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it('keeps file metadata for retry when a page cannot be removed', async () => {
    mockDelete.mockResolvedValue({ cursor: null, failed: 1 });
    await expect(
      deleteOrganizationWorkflow({ organizationId: 'own' })
    ).rejects.toThrow('files could not be removed');
    expect(mockOverwrite).toHaveBeenCalledWith('own', true);
    expect(mockRemovePayments).toHaveBeenCalledWith('own');
    expect(mockReport).toHaveBeenCalledTimes(1);
  });

  it('completes all pages before retiring payment methods', async () => {
    mockStop.mockResolvedValueOnce(1);
    mockDelete.mockResolvedValueOnce({ cursor: 'next', failed: 0 });
    mockOverwrite.mockResolvedValueOnce(false);
    await deleteOrganizationWorkflow({ organizationId: 'own' });
    expect(mockCancel).toHaveBeenCalledTimes(1);
    expect(mockCancel.mock.invocationCallOrder[0]).toBeLessThan(
      mockDelete.mock.invocationCallOrder[0]
    );
    expect(mockDelete).toHaveBeenNthCalledWith(2, 'own', 'next');
    expect(mockOverwrite).toHaveBeenCalledTimes(2);
    expect(mockOverwrite).toHaveBeenCalledWith('own', false);
    expect(mockRemovePayments.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockOverwrite.mock.invocationCallOrder[1]
    );
    expect(mockReport).not.toHaveBeenCalled();
  });
});
