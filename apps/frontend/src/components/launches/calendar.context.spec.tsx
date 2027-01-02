/** @jest-environment jsdom */

import { act, renderHook, waitFor } from '@testing-library/react';
import { ReactNode } from 'react';
import { SWRConfig } from 'swr';
import { newDayjs, setUserTimezone } from '../layout/set.timezone';
import { CalendarWeekProvider, useCalendar } from './calendar.context';

const mockFetch = jest.fn();
jest.mock('@gitroom/helpers/utils/custom.fetch', () => ({
  useFetch: () => mockFetch,
}));
jest.mock('next/navigation', () => ({
  useSearchParams: () =>
    new URLSearchParams('startDate=2026-11-09&endDate=2026-11-15'),
}));
jest.mock('react-use-cookie', () => ({
  __esModule: true,
  default: () => ['week', jest.fn()],
}));

const initial = '2026-11-09T16:00:00Z';
const moved = '2026-11-10T16:00:00Z';
const edited = '2026-11-11T16:00:00Z';

const renderCalendar = async () => {
  const { result } = renderHook(useCalendar, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          shouldRetryOnError: false,
        }}
      >
        <CalendarWeekProvider integrations={[]}>
          {children}
        </CalendarWeekProvider>
      </SWRConfig>
    ),
  });
  await waitFor(() => expect(result.current.posts).toHaveLength(2));
  return result;
};

describe('calendar rescheduling', () => {
  let serverDate: string;
  let loadFailed: boolean;
  let finishDrag: (result: 'saved' | 'rejected' | 'offline') => void;

  beforeEach(() => {
    serverDate = initial;
    loadFailed = false;
    setUserTimezone('America/Mexico_City');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: false }),
    });
    mockFetch.mockReset();
    mockFetch.mockImplementation(async (url: string) => {
      if (url === '/posts/post-1/date') {
        const result = await new Promise<string>((resolve) => {
          finishDrag = resolve;
        });
        if (result === 'offline') throw new Error('Offline');
        if (result === 'saved') serverDate = moved;
        return { ok: result === 'saved' };
      }
      if (url.startsWith('/posts?')) {
        return {
          ok: !loadFailed,
          json: async () => ({
            p: [
              { i: 'post-1', d: serverDate },
              { i: 'post-2', d: initial },
            ],
          }),
        };
      }
      return { ok: true, json: async () => (url === '/sets' ? [] : {}) };
    });
  });

  afterEach(() => setUserTimezone(null));

  it('moves one post in local time and accepts subsequent server edits', async () => {
    const calendar = await renderCalendar();
    let saving: Promise<boolean>;
    act(() => {
      saving = calendar.current.changeDate(
        'post-1',
        newDayjs('2026-11-10 10:00'),
        'schedule',
        false
      );
    });
    const [post, other] = calendar.current.posts;
    expect(post.publishDate).toBe(moved);
    expect(calendar.current.postDates.get(post)?.format('HH:mm')).toBe('10:00');
    expect(other.publishDate).toBe(initial);
    expect(serverDate).toBe(initial);
    expect(mockFetch).toHaveBeenCalledWith('/posts/post-1/date', {
      method: 'PUT',
      body: JSON.stringify({ date: moved, action: 'schedule' }),
    });

    await act(async () => {
      finishDrag('saved');
      expect(await saving).toBe(true);
    });
    serverDate = edited;
    act(() => calendar.current.reloadCalendarView());
    await waitFor(() =>
      expect(calendar.current.posts[0].publishDate).toBe(edited)
    );
    expect(calendar.current.posts[1].publishDate).toBe(initial);
  });

  it.each(['rejected', 'offline'] as const)(
    'rolls back when a move is %s, even if the refresh fails',
    async (failure) => {
      const calendar = await renderCalendar();
      let saving: Promise<boolean>;
      act(() => {
        saving = calendar.current.changeDate(
          'post-1',
          newDayjs(moved),
          'update',
          false
        );
      });
      expect(calendar.current.posts[0].publishDate).toBe(moved);
      loadFailed = true;
      await act(async () => {
        finishDrag(failure);
        expect(await saving).toBe(false);
      });
      expect(calendar.current.posts[0].publishDate).toBe(initial);
      expect(
        mockFetch.mock.calls.filter(([url]) => url.startsWith('/posts?'))
      ).toHaveLength(2);
    }
  );

  it('refreshes the series rather than moving all occurrences to one time', async () => {
    const calendar = await renderCalendar();
    let saving: Promise<boolean>;
    act(() => {
      saving = calendar.current.changeDate(
        'post-1',
        newDayjs(moved),
        'update',
        true
      );
    });
    expect(calendar.current.posts[0].publishDate).toBe(initial);
    await act(async () => {
      finishDrag('saved');
      await saving;
    });
    expect(calendar.current.posts[0].publishDate).toBe(moved);
  });
});
