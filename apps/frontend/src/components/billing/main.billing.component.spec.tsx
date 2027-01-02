/** @jest-environment jsdom */

import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Subscription } from '@prisma/client';
import { MainBillingComponent } from './main.billing.component';

const mockSubscribe = jest.fn();
const mockCancel = jest.fn();
const mockMutate = jest.fn();
const mockShow = jest.fn();
const mockPayment = jest.fn();
const mockDialog = jest.fn();
const response = (body: unknown, ok = true) => ({ ok, json: async () => body });

jest.mock('@gitroom/helpers/utils/custom.fetch', () => ({
  useFetch: () => async (path: string) => {
    if (path === '/billing/subscribe') return mockSubscribe();
    if (path === '/billing/cancel') return mockCancel();
    if (path === '/user/subscription') {
      return response({
        subscription: { subscriptionTier: 'TEAM', period: 'MONTHLY' },
      });
    }
    return response({});
  },
}));
jest.mock('swr', () => ({
  __esModule: true,
  default: () => ({}),
  useSWRConfig: () => ({ mutate: mockMutate }),
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@gitroom/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));
jest.mock('@gitroom/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, text: string) => text,
}));
jest.mock('@gitroom/react/helpers/delete.dialog', () => ({
  deleteDialog: (...args: unknown[]) => mockDialog(...args),
}));
jest.mock('./use.payment.action', () => ({
  usePaymentAction: () => mockPayment,
}));
jest.mock('./first.billing.component', () => ({
  useBillingFeatures: () => [],
}));
jest.mock('./faq.component', () => ({ FAQComponent: () => null }));
jest.mock('./billing.history.component', () => ({
  BillingHistory: () => null,
}));
jest.mock('./finish.trial', () => ({}));
jest.mock('../layout/new-modal', () => ({ useModals: () => ({}) }));
jest.mock('../layout/logout.component', () => ({
  LogoutComponent: () => null,
}));
jest.mock('../layout/dubAnalytics', () => ({ useDubClickId: () => undefined }));
jest.mock('@gitroom/helpers/utils/use.fire.events', () => ({
  useFireEvents: () => jest.fn(),
}));
jest.mock('@gitroom/helpers/utils/utm.saver', () => ({ useUtmUrl: () => '' }));

const upgrade = async () => {
  const sub = {
    subscriptionTier: 'STANDARD',
    period: 'MONTHLY',
  } as Subscription;
  render(<MainBillingComponent sub={sub} />);
  const button = screen.getAllByRole('button', {
    name: 'Upgrade',
  })[0] as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(button);
  });
  expect(mockSubscribe).toHaveBeenCalledTimes(1);
  return button;
};

describe('subscription changes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    ['HTTP failure', () => response({ id: 'ignored' }, false)],
    ['empty response', () => response({})],
    ['malformed JSON', () => ({ ok: true, json: async () => JSON.parse('{') })],
    ['invalid link', () => response({ url: 'invalid' })],
    ['error payload', () => response({ id: 'ignored', error: 'Failed' })],
    [
      'incomplete action',
      () => response({ id: 'change', requiresAction: true }),
    ],
    ['network failure', () => Promise.reject(new Error('Offline'))],
  ] as const)(
    'keeps the old plan and allows retry after %s',
    async (_, result) => {
      mockSubscribe.mockImplementationOnce(result);
      const button = await upgrade();
      expect(button.disabled).toBe(false);
      expect(button.textContent).toBe('Upgrade');
      expect(mockShow).toHaveBeenCalledTimes(1);
      expect(mockShow).toHaveBeenCalledWith(expect.any(String), 'warning');
      expect(mockPayment).not.toHaveBeenCalled();
      expect(mockMutate).not.toHaveBeenCalled();
    }
  );

  it('allows retry after a failed reactivation and waits for a confirmed result', async () => {
    const sub = {
      subscriptionTier: 'STANDARD',
      period: 'MONTHLY',
      cancelAt: new Date('2099-01-01T00:00:00Z'),
    } as Subscription;
    render(<MainBillingComponent sub={sub} />);
    const button = screen.getByRole('button', {
      name: 'Reactivate subscription',
    }) as HTMLButtonElement;
    mockCancel
      .mockResolvedValueOnce(response({ id: 'ignored' }, false))
      .mockResolvedValueOnce(response({}))
      .mockResolvedValueOnce(response({ id: 'ok' }));
    for (let attempt = 0; attempt < 2; attempt++) {
      await act(async () => {
        fireEvent.click(button);
      });
      expect(button.disabled).toBe(false);
      expect(button.textContent).toBe('Reactivate subscription');
      expect(mockShow).toHaveBeenLastCalledWith(expect.any(String), 'warning');
      expect(mockMutate).not.toHaveBeenCalled();
    }
    await act(async () => {
      fireEvent.click(button);
    });
    expect(button.textContent).toBe('Current Plan');
    expect(mockMutate).toHaveBeenCalledWith('/billing/renewal');
  });

  it('accepts a direct plan change with an id and no card challenge', async () => {
    mockSubscribe.mockResolvedValueOnce(response({ id: 'change' }));
    const button = await upgrade();
    expect(button.textContent).toBe('Current Plan');
    expect(mockPayment).not.toHaveBeenCalled();
    expect(mockMutate).toHaveBeenCalledWith('/billing/renewal');
  });

  it.each([{ blocked: true }, { portal: 'https://billing.example/' }])(
    'keeps the old plan and ends loading after a %j dialog',
    async (body) => {
      mockSubscribe.mockResolvedValueOnce(response(body));
      const button = await upgrade();
      expect(mockDialog).toHaveBeenCalledTimes(1);
      expect(button.disabled).toBe(false);
      expect(mockShow).not.toHaveBeenCalled();
      expect(mockMutate).not.toHaveBeenCalled();
    }
  );

  it('only updates the displayed plan after card confirmation succeeds', async () => {
    const body = { id: 'change', requiresAction: true, clientSecret: 'test' };
    mockSubscribe
      .mockResolvedValueOnce(response(body))
      .mockResolvedValueOnce(response(body));
    mockPayment
      .mockResolvedValueOnce({ error: 'Declined' })
      .mockResolvedValueOnce({});
    const button = await upgrade();
    expect(mockShow).toHaveBeenCalledWith('Declined', 'warning');
    expect(mockMutate).not.toHaveBeenCalled();
    expect(button.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(mockPayment).toHaveBeenCalledTimes(2);
    expect(button.textContent).toBe('Current Plan');
    expect(mockMutate).toHaveBeenCalledWith('/billing/invoices');
  });
});
