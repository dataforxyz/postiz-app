import { usePlausible } from 'next-plausible';
import { useCallback } from 'react';
import { useVariables } from '@gitroom/react/helpers/variable.context';

export const useFireEvents = () => {
  const { plausibleEnabled } = useVariables();
  const plausible = usePlausible();

  return useCallback(
    (name: string, props?: any) => {
      if (!plausibleEnabled) {
        return;
      }

      plausible(name, { props });
    },
    [plausibleEnabled, plausible]
  );
};
