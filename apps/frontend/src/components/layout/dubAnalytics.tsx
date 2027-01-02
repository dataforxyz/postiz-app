'use client';

import { useVariables } from '@gitroom/react/helpers/variable.context';
import { Analytics as DubAnalyticsIn } from '@dub/analytics/react';
import { getCookie } from 'react-use-cookie';

export const DubAnalytics = () => {
  const { dubDomain } = useVariables();
  if (!dubDomain) return null;
  return (
    <DubAnalyticsIn
      domainsConfig={{
        refer: dubDomain,
      }}
    />
  );
};

export const useDubClickId = () => {
  const { dub } = useVariables();
  if (!dub) return undefined;

  try {
    const dubCookie = getCookie('dub_partner_data', '{}');
    return JSON.parse(dubCookie)?.clickId || undefined;
  } catch {
    return undefined;
  }
};
