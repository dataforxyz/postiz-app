/** @jest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import { useUtmUrl } from './utm.saver';
import { useFireEvents } from './use.fire.events';

const mockEvent = jest.fn();
const mockVariables = {
  billingEnabled: true,
  utmTracking: false,
  plausibleEnabled: false,
};

jest.mock('@gitroom/react/helpers/variable.context', () => ({
  useVariables: () => mockVariables,
}));
jest.mock('next-plausible', () => ({ usePlausible: () => mockEvent }));
jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));

describe('optional attribution', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    localStorage.clear();
    mockVariables.utmTracking = false;
    mockVariables.plausibleEnabled = false;
    mockEvent.mockReset();
  });

  it('does not read old attribution or send events when only billing is enabled', () => {
    const read = jest.spyOn(Storage.prototype, 'getItem');
    const { result } = renderHook(() => ({
      utm: useUtmUrl(),
      fire: useFireEvents(),
    }));
    result.current.fire('purchase');
    expect(mockEvent).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalledWith('utm');
    expect(result.current.utm).toBe('');
  });

  it('reads Mantine values only while enabled and gates analytics separately', () => {
    mockVariables.utmTracking = true;
    const { result, rerender } = renderHook(() => ({
      utm: useUtmUrl(),
      fire: useFireEvents(),
    }));
    act(() => {
      localStorage.setItem('utm', JSON.stringify('source'));
      window.dispatchEvent(new CustomEvent('mantine-local-storage'));
    });
    expect(result.current.utm).toBe('source');
    result.current.fire('purchase');
    expect(mockEvent).not.toHaveBeenCalled();
    mockVariables.utmTracking = false;
    mockVariables.plausibleEnabled = true;
    rerender();
    expect(result.current.utm).toBe('');
    result.current.fire('purchase');
    expect(mockEvent).toHaveBeenCalledWith('purchase', { props: undefined });
  });
});
