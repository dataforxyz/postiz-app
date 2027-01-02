/** @jest-environment jsdom */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { newDayjs, setUserTimezone } from '../layout/set.timezone';
import { CalendarColumn, DayView } from './calendar';
import { CalendarContext, Integrations, useCalendar } from './calendar.context';

type DropTarget = {
  canDrop: () => boolean;
  drop: (post: { id: string }) => Promise<void>;
};
const mockTargets: DropTarget[] = [];
const mockOpen = jest.fn();
const mockShow = jest.fn();
const changeDate = jest.fn();
jest.mock('react-dnd', () => ({
  useDrop: (factory: () => DropTarget) => {
    mockTargets.push(factory());
    return [{ canDrop: false }, undefined];
  },
}));
jest.mock('../layout/new-modal', () => ({
  useModals: () => ({ openModal: mockOpen, closeAll: jest.fn() }),
}));
jest.mock('@gitroom/react/toaster/toaster', () => ({
  useToaster: () => ({ show: mockShow }),
}));
jest.mock('@gitroom/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, text: string) => text,
}));
jest.mock('@gitroom/react/helpers/delete.dialog', () => ({}));
jest.mock('./add.provider.component', () => ({
  useAddProvider: () => jest.fn(),
}));
jest.mock('./statistics', () => ({}));
jest.mock('./missing-release.modal', () => ({}));
jest.mock('./reconnect.suggested', () => ({}));
jest.mock('../new-launch/add.edit.modal', () => ({ AddEditModal: () => null }));

function Grid({ day = false, published = false, queuedAt = '' }) {
  const calendar = useCalendar();
  const channel = {
    id: '1',
    identifier: 'facebook',
    // 10:15, 10:30 and 10:31 in Mexico City
    time: [975, 990, 991].map((time) => ({ time })),
  } as Integrations;
  const posts =
    published || queuedAt
      ? [
          {
            id: 'post',
            state: published ? 'PUBLISHED' : 'QUEUE',
            publishDate: new Date(queuedAt || '2026-11-09T15:00:00Z'),
          } as (typeof calendar.posts)[number],
        ]
      : [];
  return (
    <CalendarContext.Provider
      value={{
        ...calendar,
        display: day ? 'day' : 'week',
        startDate: '2026-11-10',
        currentHour: newDayjs().startOf('hour'),
        integrations: [channel],
        loading: false,
        posts,
        postDates: new Map(posts.map((post) => [post, newDayjs('2026-11-09')])),
        changeDate,
      }}
    >
      {day ? (
        <DayView />
      ) : (
        <>
          <CalendarColumn getDate={newDayjs('2026-11-10 10:00')} />
          <CalendarColumn getDate={newDayjs('2026-11-10 11:00')} />
        </>
      )}
    </CalendarContext.Provider>
  );
}

describe('calendar drop targets', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-10T16:30:20Z'));
    setUserTimezone('America/Mexico_City');
    mockTargets.length = 0;
    jest.clearAllMocks();
    changeDate.mockResolvedValue(true);
  });

  afterEach(() => {
    setUserTimezone(null);
    jest.useRealTimers();
  });

  it('allows only future day slots and disables them on the minute tick', async () => {
    render(<Grid day />);
    expect(mockTargets.map((target) => target.canDrop())).toEqual([
      false,
      false,
      true,
    ]);
    const [past, current, future] = mockTargets;
    await past.drop({ id: 'post' });
    await current.drop({ id: 'post' });
    expect(changeDate).not.toHaveBeenCalled();
    await future.drop({ id: 'post' });
    expect(changeDate.mock.calls[0][1].format('HH:mm')).toBe('10:31');
    fireEvent.click(screen.getAllByAltText('facebook')[0]);
    expect(mockOpen.mock.calls[0][0].children.props.date.format('HH:mm')).toBe(
      '10:31'
    );
    act(() => {
      jest.advanceTimersByTime(40000);
    });
    expect(screen.queryByAltText('facebook')).toBeNull();
    await future.drop({ id: 'post' });
    expect(changeDate).toHaveBeenCalledTimes(1);
  });

  it('rejects drops at the elapsed start of the current week hour', async () => {
    render(<Grid />);
    const [current, next] = mockTargets;
    expect(current.canDrop()).toBe(false);
    await current.drop({ id: 'post' });
    expect(changeDate).not.toHaveBeenCalled();
    expect(next.canDrop()).toBe(true);
    await next.drop({ id: 'post' });
    expect(changeDate.mock.calls[0][1].format('HH:mm')).toBe('11:00');
  });

  it('never offers a details-only restart for an already due upload', async () => {
    render(<Grid queuedAt="2026-11-10T16:30:20Z" />);
    const pending = mockTargets[1].drop({ id: 'post' });
    render(mockOpen.mock.calls[0][0].children);
    expect(screen.getByText(/may already be live/)).toBeTruthy();
    expect(screen.queryByText('Just update the post details')).toBeNull();
    fireEvent.click(screen.getByText('Cancel'));
    await pending;
    expect(changeDate).not.toHaveBeenCalled();
  });

  it('moves future queued posts without requesting an explicit republish', async () => {
    render(<Grid queuedAt="2026-11-10T16:45:00Z" />);
    await mockTargets[1].drop({ id: 'post' });
    expect(mockOpen).not.toHaveBeenCalled();
    expect(changeDate.mock.calls[0][2]).toBe('update');
  });

  it('rechecks the target after a republish confirmation', async () => {
    render(<Grid published />);
    const pending = mockTargets[1].drop({ id: 'post' });
    render(mockOpen.mock.calls[0][0].children);
    jest.setSystemTime(new Date('2026-11-10T17:00:01Z'));
    fireEvent.click(screen.getByText('Reschedule the post'));
    await pending;
    expect(changeDate).not.toHaveBeenCalled();
    expect(mockShow).toHaveBeenCalledWith(
      'Could not update the post date',
      'warning'
    );
  });
});
