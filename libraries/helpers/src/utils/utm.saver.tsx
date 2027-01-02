'use client';

import { FC, useEffect, useSyncExternalStore } from 'react';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useSearchParams } from 'next/navigation';
import { useLocalStorage } from '@mantine/hooks';
import { useFireEvents } from '@gitroom/helpers/utils/use.fire.events';

const UtmSaver: FC = () => {
  const query = useSearchParams();
  const [value, setValue] = useLocalStorage({ key: 'utm', defaultValue: '' });
  const searchParams = useSearchParams();
  const fireEvents = useFireEvents();

  // the Facebook pixel StartTrial is sent by the backend once Stripe confirms
  // the trial, firing it here as well would count it twice
  useEffect(() => {
    if (searchParams.get('check')) {
      fireEvents('purchase');
    }
  }, []);

  useEffect(() => {
    const landingUrl = localStorage.getItem('landingUrl');
    if (landingUrl) {
      return;
    }

    localStorage.setItem('landingUrl', window.location.href);
    localStorage.setItem('referrer', document.referrer);
  }, []);

  useEffect(() => {
    const utm = query.get('utm_source') || query.get('utm') || query.get('ref');
    if (utm && !value) {
      setValue(utm);
    }
  }, [query, value]);

  return <></>;
};

// Match both Mantine's same-window writes and storage changes in other tabs.
const subscribeToUtm = (notify: () => void) => {
  window.addEventListener('storage', notify);
  window.addEventListener('mantine-local-storage', notify);
  return () => {
    window.removeEventListener('storage', notify);
    window.removeEventListener('mantine-local-storage', notify);
  };
};
const noUtm = () => '';
const noSubscription = () => () => {};
const readUtm = () => {
  try {
    const value = JSON.parse(localStorage.getItem('utm') || 'null');
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
};

export const useUtmUrl = () => {
  const { utmTracking } = useVariables();
  return useSyncExternalStore(
    utmTracking ? subscribeToUtm : noSubscription,
    utmTracking ? readUtm : noUtm,
    noUtm
  );
};
export default UtmSaver;
