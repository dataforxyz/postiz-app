/** @jest-environment jsdom */

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { StrictMode } from 'react';
import { SWRConfig } from 'swr';
import { FacebookContinue } from '../new-launch/providers/continue-provider/facebook/facebook.continue';
import { ContinueProvider } from '../layout/continue.provider';
import { newDayjs } from '../layout/set.timezone';
import type { Integrations } from './calendar.context';
import { ContinueIntegration } from './continue.integration';
import { IntegrationContext } from './helpers/use.integration';

const mockFetch = jest.fn();
const mockPush = jest.fn();
const mockOpenModal = jest.fn();
jest.mock('../layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpenModal }),
}));
jest.mock('../layout/user.context', () => ({
  useUser: () => ({ totalChannels: 10 }),
}));
jest.mock('@gitroom/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams('added=tumblr&continue=login'),
}));
jest.mock('@gitroom/frontend/components/layout/redirect', () => ({
  ...jest.requireActual('@gitroom/frontend/components/layout/redirect'),
  Redirect: ({ url }: { url: string }) => <a href={url}>Return</a>,
}));
jest.mock('@gitroom/frontend/components/layout/top.tip', () => ({
  ToolTip: () => null,
}));
jest.mock('./connect.link', () => ({
  Row: ({ children }: { children: string }) => <div>{children}</div>,
}));
jest.mock('@gitroom/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, text: string, values?: Record<string, string>) =>
    text.replace(/{{(\w+)}}/g, (_, name) => values?.[name] || ''),
}));

const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const returnURL =
  'https://client.example/complete?state=a%2Bb&org=demo#channels';
const login = {
  inBetweenSteps: true,
  id: 'login',
  pages: [
    { id: '1', name: 'Page A', pageId: '101' },
    { id: '2', name: 'Page B', pageId: '102' },
    { id: '3', name: 'Existing page', pageId: '103', connected: true },
    {
      id: '4',
      name: 'No access',
      pageId: '104',
      disabledReason: 'not_granted',
    },
  ],
};

function start(logged = false, provider = 'facebook') {
  return render(
    <StrictMode>
      <SWRConfig value={{ provider: () => new Map() }}>
        <ContinueIntegration
          logged={logged}
          provider={provider}
          searchParams={{
            state: 'connect-state',
            code: 'code',
            confirmed: true,
          }}
        />
      </SWRConfig>
    </StrictMode>
  );
}

const save = async () => {
  fireEvent.click(await screen.findByText('Page A'));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  });
};

const expectError = async (message: string) => {
  await screen.findByText(message);
  expect(screen.queryByText('Channel Connected!')).toBeNull();
  const url = new URL(screen.getByText('Return').getAttribute('href')!);
  expect(url.hash).toBe('#channels');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    org: 'demo',
    state: 'a+b',
    status: 'error',
    message,
    failed: 'facebook',
    msg: message,
  });
};

describe('connect links and the two-step picker', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockPush.mockReset();
    mockOpenModal.mockReset();
  });

  it('opens a local return as a document and cancels obsolete redirect timers', () => {
    const { Redirect } =
      jest.requireActual<typeof import('../layout/redirect')>(
        '../layout/redirect'
      );
    jest.useFakeTimers();
    const previousURL = window.location.href;
    try {
      const { rerender, unmount } = render(
        <Redirect url={returnURL} delay={3000} />
      );
      rerender(<Redirect url="#connected" delay={3000} />);
      act(() => {
        jest.advanceTimersByTime(3000);
      });
      expect(window.location.hash).toBe('#connected');
      rerender(<Redirect url={returnURL} delay={3000} />);
      unmount();
      act(() => {
        jest.advanceTimersByTime(3000);
      });
      expect(mockPush).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', previousURL);
      jest.useRealTimers();
    }
  });

  it('shows the pending login’s primary blog on resume and keeps other connected blogs hidden', async () => {
    mockFetch
      .mockResolvedValueOnce(
        response(200, {
          integrations: [
            { id: 'login', internalId: 'primary', inBetweenSteps: true },
            { id: 'saved', internalId: 'secondary', inBetweenSteps: false },
          ],
        })
      )
      .mockResolvedValueOnce(
        response(201, [
          { id: 'primary', name: 'Main blog', primary: true },
          { id: 'secondary', name: 'Other blog' },
        ])
      )
      .mockResolvedValueOnce(response(201, { success: true }));
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <StrictMode>
          <ContinueProvider />
        </StrictMode>
      </SWRConfig>
    );
    await waitFor(() => expect(mockOpenModal).toHaveBeenCalledTimes(1));
    const close = jest.fn();
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        {mockOpenModal.mock.calls[0][0].children(close)}
      </SWRConfig>
    );
    fireEvent.click(await screen.findByText('Main blog'));
    expect(screen.queryByText('Other blog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(mockFetch).toHaveBeenLastCalledWith(
      '/integrations/provider/login/connect',
      {
        method: 'POST',
        body: JSON.stringify({ id: 'primary' }),
      }
    );
  });

  it('only confirms after an explicit click and exchanges the code once', async () => {
    mockFetch
      .mockResolvedValueOnce(
        response(428, { confirm: { workspace: 'Workspace' } })
      )
      .mockResolvedValueOnce(response(201, { id: 'one', returnURL }));
    start();
    const confirm = await screen.findByText('Yes, connect my account');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).confirmed).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    expect(JSON.parse(mockFetch.mock.calls[1][1].body).confirmed).toBe(true);
    const url = new URL(mockPush.mock.calls[0][0]);
    expect(url.searchParams.get('added')).toBe('facebook');
    expect(url.searchParams.get('state')).toBe('a+b');
    expect(url.hash).toBe('#channels');
  });

  it.each([400, 406, 409])(
    'preserves the message and state after HTTP %i',
    async (status) => {
      const msg = 'Permission missing & page #1?';
      mockFetch.mockResolvedValueOnce(response(status, { msg, returnURL }));
      start();
      await expectError(msg);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    }
  );

  it('reports invalid OAuth page data without exchanging the code twice', async () => {
    mockFetch.mockResolvedValueOnce(
      response(201, { ...login, pages: false, returnURL })
    );
    start();
    await expectError('Could not connect to the platform');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/delete your integration/i)).toBeNull();
  });

  it('keeps the provider guidance for a successful empty page list', async () => {
    mockFetch.mockResolvedValueOnce(response(201, { ...login, pages: [] }));
    start();
    await screen.findByText(/couldn't find any business/i);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('preserves the callback state and fragment when the channel picker is cancelled', async () => {
    mockFetch.mockResolvedValueOnce(
      response(201, { ...login, pages: [], returnURL })
    );
    start();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Back to Postiz' })
    );
    expect(mockPush).toHaveBeenCalledTimes(1);
    const url = new URL(mockPush.mock.calls[0][0]);
    expect(url.hash).toBe('#channels');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      org: 'demo',
      state: 'a+b',
      status: 'error',
      message: 'Channel setup cancelled',
      failed: 'facebook',
      msg: 'Channel setup cancelled',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each<[number, unknown]>([
    [503, []],
    [201, false],
    [201, { error: 'Unavailable' }],
    [201, [null]],
  ])('retries a failed in-app page list (%i, %j)', async (status, body) => {
    mockFetch
      .mockResolvedValueOnce(response(status, body))
      .mockResolvedValueOnce(response(201, login.pages));
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <IntegrationContext.Provider
          value={{
            integration: { id: login.id } as Integrations,
            date: newDayjs(),
            allIntegrations: [],
            value: [],
          }}
        >
          <FacebookContinue onSave={jest.fn()} existingId={['3']} />
        </IntegrationContext.Provider>
      </SWRConfig>
    );
    await screen.findByRole('alert');
    expect(screen.queryByText(/delete your integration/i)).toBeNull();
    expect(screen.queryByText('Save')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Page A');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Existing page')).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenLastCalledWith('/integrations/function', {
      method: 'POST',
      body: JSON.stringify({ name: 'pages', id: login.id }),
    });
  });

  it('uses one selection for a single-page link and reports a failed save', async () => {
    mockFetch
      .mockResolvedValueOnce(response(201, { ...login, returnURL }))
      .mockResolvedValueOnce(
        response(400, { msg: 'Page no longer available' })
      );
    start();
    fireEvent.click(await screen.findByText('Page B'));
    await save();
    await expectError('Page no longer available');
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toEqual({
      state: 'connect-state',
      page: '1',
    });
  });

  it('blocks ungranted and over-quota pages, allows reconnects, and shows partial results to guests', async () => {
    mockFetch
      .mockResolvedValueOnce(
        response(201, { ...login, multiAdd: true, maxNew: 1 })
      )
      .mockResolvedValueOnce(
        response(201, {
          success: false,
          failed: [{ index: 0, error: 'Permission denied' }],
        })
      );
    start(false, 'instagram');
    fireEvent.click(await screen.findByText('No access'));
    const button = screen.getByRole('button', {
      name: 'Save',
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByText('Page A'));
    fireEvent.click(screen.getByText('Page B'));
    fireEvent.click(screen.getByText('Existing page'));
    fireEvent.click(button);
    await screen.findByText('1 of 2 channels added, Permission denied');
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toEqual({
      state: 'connect-state',
      pages: [
        { id: '1', pageId: '101' },
        { id: '3', pageId: '103' },
      ],
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('reports a 201 response where every selected page failed as an error', async () => {
    mockFetch
      .mockResolvedValueOnce(
        response(201, { ...login, multiAdd: true, returnURL })
      )
      .mockResolvedValueOnce(
        response(201, {
          success: false,
          failed: [{ index: 0, error: 'Missing access' }],
        })
      );
    start();
    await save();
    await expectError('Missing access');
  });

  it('shows the error instead of keeping the picker open after a network failure', async () => {
    mockFetch
      .mockResolvedValueOnce(response(201, login))
      .mockRejectedValueOnce(new Error('Offline'));
    start();
    await save();
    await screen.findByText('Failed to save channel configuration');
    expect(screen.queryByText('Save')).toBeNull();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('falls back to a connect link in a different workspace without exposing its plan', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      switch (url) {
        case '/integrations/social-connect/facebook':
          return response(201, { ...login, multiAdd: true, returnURL });
        case '/user/self':
          return response(200, { totalChannels: 20 });
        case '/integrations/list':
          return response(200, { integrations: [{ id: 'another-workspace' }] });
        case '/integrations/provider/login/connect':
          return response(404, { message: 'Integration not found' });
        case '/integrations/public/provider/login/connect':
          return response(201, { success: true, failed: [] });
        default:
          throw new Error('Unexpected request');
      }
    });
    start(true);
    await save();
    await waitFor(() => expect(mockPush).toHaveBeenCalledTimes(1));
    expect(
      screen.queryByText('Existing Channels / Plan Channel Quota')
    ).toBeNull();
    const requests = mockFetch.mock.calls.filter(([url]) =>
      url.endsWith('/login/connect')
    );
    expect(requests.map(([url]) => url)).toEqual([
      '/integrations/provider/login/connect',
      '/integrations/public/provider/login/connect',
    ]);
    expect(requests[1][1].body).toBe(requests[0][1].body);
    expect(new URL(mockPush.mock.calls[0][0]).searchParams.get('added')).toBe(
      'facebook'
    );
  });
});
