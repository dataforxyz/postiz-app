/** @jest-environment jsdom */

import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from '@testing-library/react';
import { FAQComponent } from '../billing/faq.component';
import { GlobalSettings } from './global.settings';
import DeleteAccountComponent, {
  useAccountDeletionPermissions,
} from './delete-account.component';
import { DeleteAccountLink } from './delete-account.link';

const mockFetch = jest.fn();
const mockDialog = jest.fn();
const mockShow = jest.fn();
const mockUser = {
  isSuperAdmin: true,
  impersonate: false,
  canSendDeletionLink: true,
  canPurgeAccount: false,
  deletedAt: null as Date | null,
  tier: { current: 'FREE' },
};
const mockVariables = { selfServiceAccountDeletion: true };
jest.mock('@gitroom/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
jest.mock('@gitroom/react/helpers/variable.context', () => ({
  useVariables: () => mockVariables,
}));
jest.mock('../layout/user.context', () => ({ useUser: () => mockUser }));
jest.mock('../layout/layout.context', () => ({ setCookie: jest.fn() }));
jest.mock('../layout/loading', () => ({ LoadingComponent: () => null }));
jest.mock('../ui/icons', () => ({ TrashIcon: () => null }));
jest.mock('next/dynamic', () => () => () => null);
jest.mock('./authentication.component', () => () => null);
jest.mock('./email-notifications.component', () => () => null);
jest.mock('./shortlink-preference.component', () => () => null);
jest.mock('./auto-link-preview.component', () => () => null);
jest.mock('@gitroom/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));
jest.mock('@gitroom/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, text: string) => text,
}));
jest.mock('@gitroom/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: unknown[]) => mockDialog(...args),
}));

const info = { hasSubscription: true, hasAdditionalMembers: true };
const link = {
  ...info,
  email: 'member@example.org',
  deleted: false,
  valid: true,
  expires: '2099-01-01T00:00:00.000Z',
};
const response = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});
const button = { name: 'Delete Account' };
const clickDelete = async () => {
  const action = await screen.findByRole('button', button);
  await act(async () => {
    fireEvent.click(action);
  });
};
const checkWarning = () => {
  expect(mockDialog).toHaveBeenCalledWith(
    expect.stringContaining(
      'Apple App Store or Google Play, cancel there before deleting your account'
    ),
    'Yes, delete my account'
  );
  expect(mockDialog.mock.calls[0][0]).not.toContain(
    'your subscription will be cancelled'
  );
};

beforeEach(() => {
  jest.resetAllMocks();
  mockUser.isSuperAdmin = true;
  mockUser.impersonate = false;
  mockUser.canSendDeletionLink = true;
  mockUser.canPurgeAccount = false;
  mockUser.deletedAt = null;
  mockVariables.selfServiceAccountDeletion = true;
});

it('hides the assisted link when the server rejects self-impersonation', () => {
  mockUser.impersonate = true;
  mockUser.canSendDeletionLink = false;
  expect(renderHook(useAccountDeletionPermissions).result.current).toEqual({
    canDeleteAccount: false,
    canSendDeletionLink: false,
    canPurgeAccount: false,
  });
});

it.each([
  [false, true, true, true, true, false],
  [true, false, true, true, true, false],
  [true, true, false, true, true, false],
  [true, true, true, false, true, false],
  [true, true, true, true, false, false],
  [true, true, true, true, true, true],
])(
  'requires opt-in, admin, impersonation, deletion and server approval to purge %#',
  (enabled, admin, impersonating, deleted, approved, allowed) => {
    mockVariables.selfServiceAccountDeletion = enabled;
    mockUser.isSuperAdmin = admin;
    mockUser.impersonate = impersonating;
    mockUser.deletedAt = deleted ? new Date() : null;
    mockUser.canPurgeAccount = approved;
    const { result } = renderHook(useAccountDeletionPermissions);
    expect(result.current.canPurgeAccount).toBe(allowed);
    if (deleted) {
      expect(result.current.canDeleteAccount).toBe(false);
      expect(result.current.canSendDeletionLink).toBe(false);
    }
  }
);

it.each([
  [false, true, false, false, false],
  [false, true, true, false, false],
  [true, false, false, false, false],
  [true, false, true, false, false],
  [true, true, true, false, true],
  [true, true, false, true, false],
])(
  'respects deletion enabled=%s, instance admin=%s and impersonation=%s',
  (enabled, admin, impersonating, direct, assisted) => {
    mockVariables.selfServiceAccountDeletion = enabled;
    mockUser.isSuperAdmin = admin;
    mockUser.impersonate = impersonating;
    render(
      <>
        <GlobalSettings />
        <FAQComponent />
      </>
    );
    expect(!!screen.queryByText('Delete your account')).toBe(direct);
    expect(!!screen.queryByText('How can I delete my account?')).toBe(direct);
    expect(
      renderHook(useAccountDeletionPermissions).result.current
        .canSendDeletionLink
    ).toBe(assisted);
    expect(mockFetch).not.toHaveBeenCalled();
  }
);

it('never falls back to the last successful check when an account lookup fails', async () => {
  render(<DeleteAccountComponent />);
  mockFetch
    .mockResolvedValueOnce(response(info))
    .mockResolvedValueOnce(response(info, 403))
    .mockResolvedValueOnce(response({ hasSubscription: 'false' }))
    .mockResolvedValueOnce({ ok: true, json: async () => JSON.parse('{') })
    .mockRejectedValueOnce(new Error('offline'));
  mockDialog.mockResolvedValueOnce(false);
  await clickDelete();
  checkWarning();
  expect(mockDialog.mock.calls[0][0]).toContain('Team members');
  for (let i = 0; i < 4; i++) {
    await clickDelete();
    expect(mockShow).toHaveBeenCalledTimes(i + 1);
    expect(mockDialog).toHaveBeenCalledTimes(1);
  }
  expect(mockFetch.mock.calls.map(([path]) => path)).toEqual(
    Array(5).fill('/user/delete-account-info')
  );
});

it('reports a failed direct deletion and permits another attempt', async () => {
  render(<DeleteAccountComponent />);
  mockFetch
    .mockResolvedValueOnce(response(info))
    .mockRejectedValueOnce(new Error('offline'));
  mockDialog.mockResolvedValueOnce(true);
  await clickDelete();
  expect(mockShow).toHaveBeenCalledWith(
    'Could not delete your account',
    'warning'
  );
  expect(
    (screen.getByRole('button', button) as HTMLButtonElement).disabled
  ).toBe(false);
});

it('warns about store charges on the signed link even without a recorded subscription', async () => {
  mockFetch
    .mockResolvedValueOnce(response({ ...link, hasSubscription: false }))
    .mockRejectedValueOnce(new Error('offline'));
  mockDialog.mockResolvedValueOnce(true);
  render(<DeleteAccountLink token="disposable" logged={false} />);
  await clickDelete();
  checkWarning();
  expect(mockFetch).toHaveBeenLastCalledWith(
    '/public/delete-account-link/delete',
    {
      method: 'POST',
      body: JSON.stringify({ token: 'disposable' }),
    }
  );
  expect(screen.getByText('Could not delete your account')).toBeTruthy();
  expect(screen.queryByRole('button', button)).toBeNull();
});

it('submits the assisted request only after the user confirms', async () => {
  mockFetch
    .mockResolvedValueOnce(response(link))
    .mockResolvedValueOnce(response({}, 201));
  mockDialog.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  render(<DeleteAccountLink token="disposable" logged={false} />);
  await clickDelete();
  expect(mockFetch).toHaveBeenCalledTimes(1);
  await clickDelete();
  expect(screen.getByText('Your account has been deleted.')).toBeTruthy();
  expect(screen.queryByRole('button', button)).toBeNull();
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('does not carry a valid link into a failed verification of a different token', async () => {
  mockFetch
    .mockResolvedValueOnce(response(link))
    .mockResolvedValueOnce(response(link, 404));
  const { rerender } = render(<DeleteAccountLink token="one" logged={false} />);
  await screen.findByRole('button', button);
  rerender(<DeleteAccountLink token="two" logged={false} />);
  expect(
    await screen.findByText(/Could not verify your deletion link/)
  ).toBeTruthy();
  expect(screen.queryByRole('button', button)).toBeNull();
  expect(mockDialog).not.toHaveBeenCalled();
});

it.each([
  [{ ...link, hasAdditionalMembers: null }, /Could not verify/],
  [{ ...link, expires: 'invalid' }, /Could not verify/],
  [{ deleted: false, valid: false }, /Contact support for a new link/],
  [{ deleted: true, valid: false }, /already been deleted/],
] as const)('rejects an unusable deletion link %#', async (data, message) => {
  mockFetch.mockResolvedValueOnce(response(data));
  render(<DeleteAccountLink token="disposable" logged={false} />);
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.queryByRole('button', button)).toBeNull();
  expect(screen.queryByText(/from Settings/)).toBeNull();
  expect(mockDialog).not.toHaveBeenCalled();
});
