import React, {
  FC,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { HttpStatusCode } from 'axios';
import { useRouter, useSearchParams } from 'next/navigation';
import { IntegrationContext } from '@gitroom/frontend/components/launches/helpers/use.integration';
import useSWR, { useSWRConfig } from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { readPageSaveResult } from '@gitroom/frontend/components/new-launch/providers/continue-provider/with-continue-provider';
import { continueProviderList } from '@gitroom/frontend/components/new-launch/providers/continue-provider/list';
import { newDayjs } from '@gitroom/frontend/components/layout/set.timezone';
import { useModals } from '@gitroom/frontend/components/layout/new-modal';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
export const Null: FC<{
  onSave: (data: any) => Promise<void>;
  existingId: string[];
}> = () => null;
export const ContinueProvider: FC = () => {
  const { mutate } = useSWRConfig();
  const fetch = useFetch();
  const searchParams = useSearchParams();
  const added = searchParams.get('added');
  const continueId = searchParams.get('continue');
  const router = useRouter();
  const user = useUser();
  const load = useCallback(
    async (path: string) => {
      const list = (await (await fetch(path)).json()).integrations;
      return list;
    },
    [fetch]
  );
  const { data: integrations, isLoading } = useSWR('/integrations/list', load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    revalidateOnMount: true,
    refreshWhenHidden: false,
    refreshWhenOffline: false,
    fallbackData: [],
  });
  const refreshList = useCallback(() => {
    mutate('/integrations/list');
    const url = new URL(window.location.href);
    url.searchParams.delete('added');
    url.searchParams.delete('continue');
    router.push(url.toString());
  }, [mutate, router]);
  const Provider = useMemo(() => {
    if (!added) {
      return Null;
    }
    return (
      continueProviderList[added as keyof typeof continueProviderList] || Null
    );
  }, [added]);

  // the modal reads the list once, when it opens
  if (!added || !continueId || !integrations || isLoading) {
    return null;
  }

  // A pending login may have the same ID as the page the user must select.
  const otherChannels = integrations.filter((p: any) => p.id !== continueId);
  return (
    <ContinueModal
      refreshList={refreshList}
      added={added}
      continueId={continueId}
      integrations={otherChannels.map((p: any) => p.internalId)}
      channelQuota={{
        // counted like the channel limit check, without this login's slot
        used: otherChannels.filter((p: any) => !p.refreshNeeded).length,
        total: user?.totalChannels || 0,
      }}
      provider={Provider}
    />
  );
};

const ModalContent: FC<{
  continueId: string;
  added: any;
  provider: any;
  closeModal: () => void;
  integrations: string[];
  channelQuota: { used: number; total: number };
}> = ({
  continueId,
  added,
  provider: Provider,
  closeModal,
  integrations,
  channelQuota,
}) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();

  const [isSaving, setIsSaving] = useState(false);
  const onSave = useCallback(
    async (data: any) => {
      if (isSaving) return;
      setIsSaving(true);
      try {
        const response = await fetch(
          `/integrations/provider/${continueId}/connect`,
          {
            method: 'POST',
            body: JSON.stringify(data),
          }
        );
        const { rejected, failed, error } = await readPageSaveResult(
          response,
          data?.pages?.length
        );
        if (rejected) {
          if (response.status !== HttpStatusCode.PaymentRequired) {
            toaster.show(error, 'warning');
          }
          return;
        }
        if (failed) {
          toaster.show(
            t(
              'some_pages_could_not_be_added',
              '{{count}} of the selected pages could not be added: {{error}}',
              {
                count: failed,
                error,
                interpolation: { escapeValue: false },
              }
            ),
            'warning'
          );
        }
        closeModal();
      } catch {
        toaster.show(
          t('could_not_save_channel', 'Failed to save channel configuration'),
          'warning'
        );
      } finally {
        setIsSaving(false);
      }
    },
    [continueId, closeModal, toaster, t, fetch, isSaving]
  );

  return (
    <IntegrationContext.Provider
      value={{
        date: newDayjs(),
        value: [],
        allIntegrations: [],
        integration: {
          editor: 'normal',
          additionalSettings: '',
          display: '',
          time: [
            {
              time: 0,
            },
          ],
          id: continueId,
          type: '',
          name: '',
          picture: '',
          inBetweenSteps: true,
          changeNickName: false,
          changeProfilePicture: false,
          identifier: added,
        },
      }}
    >
      <Provider
        onSave={onSave}
        isSaving={isSaving}
        existingId={integrations}
        allowMultiple={!!channelQuota.total}
        maxNew={Math.max(1, channelQuota.total - channelQuota.used)}
        connectedIds={integrations}
        channelQuota={channelQuota}
      />
    </IntegrationContext.Provider>
  );
};

const ContinueModal: FC<{
  continueId: string;
  added: any;
  provider: any;
  integrations: string[];
  channelQuota: { used: number; total: number };
  refreshList: () => void;
}> = (props) => {
  const { openModal } = useModals();
  const openedId = useRef('');

  useEffect(() => {
    if (openedId.current === props.continueId) return;
    openedId.current = props.continueId;
    openModal({
      id: `continue-provider-${props.continueId}`,
      title: 'Configure Channel',
      onClose: props.refreshList,
      children: (close) => <ModalContent {...props} closeModal={close} />,
    });
  }, [openModal, props]);

  return null;
};
