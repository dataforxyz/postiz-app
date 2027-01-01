'use client';

import React, { FC, useCallback, useState } from 'react';
import useSWRMutation from 'swr/mutation';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { Button } from '@gitroom/react/form/button';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { setCookie } from '@gitroom/frontend/components/layout/layout.context';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { TrashIcon } from '@gitroom/frontend/components/ui/icons';

export const useAccountDeletionPermissions = () => {
  const { selfServiceAccountDeletion } = useVariables();
  const user = useUser();
  const enabled = !!selfServiceAccountDeletion && !!user?.isSuperAdmin;
  return {
    canDeleteAccount: enabled && !user?.impersonate && !user?.deletedAt,
    canSendDeletionLink:
      enabled &&
      user.impersonate &&
      !user.deletedAt &&
      !!user.canSendDeletionLink,
    canPurgeAccount:
      enabled && user.impersonate && !!user.deletedAt && !!user.canPurgeAccount,
  };
};

export interface DeleteAccountInfo {
  hasSubscription: boolean;
  hasAdditionalMembers: boolean;
}

export const isDeleteAccountInfo = (
  info?: Partial<DeleteAccountInfo>
): info is DeleteAccountInfo =>
  typeof info?.hasSubscription === 'boolean' &&
  typeof info?.hasAdditionalMembers === 'boolean';

const useDeleteAccountInfo = () => {
  const fetch = useFetch();

  // Use the result of this click, even if a previous check succeeded.
  return useSWRMutation('/user/delete-account-info', async (path) => {
    const response = await fetch(path);
    const info = response.ok && (await response.json());
    return isDeleteAccountInfo(info) ? info : null;
  });
};

// Assisted deletion uses the same warning without requiring a signed-in user.
export const useDeleteAccountConfirm = () => {
  const t = useT();

  return useCallback(
    (info: DeleteAccountInfo) => {
      const message = [
        t(
          'delete_account_permanent',
          'Deleting your account permanently removes your organizations, channels and posts.'
        ),
        info.hasAdditionalMembers &&
          t(
            'delete_account_team_access',
            'Team members will lose access to those organizations.'
          ),
        info.hasSubscription &&
          t(
            'delete_account_direct_billing',
            'We will request cancellation of subscriptions billed directly by us.'
          ),
        t(
          'delete_account_store_billing',
          'If you subscribed through the Apple App Store or Google Play, cancel there before deleting your account. Deleting your account will not stop store charges.'
        ),
      ]
        .filter(Boolean)
        .join(' ');

      return deleteDialog(
        message,
        t('yes_delete_my_account', 'Yes, delete my account')
      );
    },
    [t]
  );
};

const DeleteAccountComponent: FC<{ isLink?: boolean }> = ({ isLink }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const { isSecured } = useVariables();
  const [loading, setLoading] = useState(false);
  const { trigger: checkAccount, isMutating: checking } =
    useDeleteAccountInfo();
  const confirmDelete = useDeleteAccountConfirm();

  const deleteAccount = useCallback(async () => {
    const info = await checkAccount().catch(() => null);
    if (!info) {
      toaster.show(
        t(
          'could_not_check_account',
          'Could not check your account. Try again.'
        ),
        'warning'
      );
      return;
    }
    if (!(await confirmDelete(info))) {
      return;
    }

    setLoading(true);
    try {
      const response = await fetch('/user/delete-account', {
        method: 'POST',
      });

      if (response.status !== 200 && response.status !== 201) {
        const data = await response.json().catch(() => null);
        toaster.show(
          (typeof data?.message === 'string' && data.message) ||
            t('could_not_delete_account', 'Could not delete your account'),
          'warning'
        );
        return;
      }

      if (!isSecured) {
        setCookie('auth', '', -10);
      }
      window.location.href = '/';
    } catch {
      toaster.show(
        t('could_not_delete_account', 'Could not delete your account'),
        'warning'
      );
    } finally {
      setLoading(false);
    }
  }, [checkAccount, confirmDelete, fetch, isSecured, t, toaster]);

  const loadingOverlay = loading && (
    <div className="text-textColor fixed start-0 top-0 bg-primary/80 z-[500] w-full h-full animate-fade flex flex-col items-center justify-center gap-[24px]">
      <div className="w-[48px] h-[48px] border-[3px] border-forth border-t-transparent rounded-full animate-spin" />
      <div className="text-[20px] font-semibold">
        {t('deleting_your_account', 'Deleting your account...')}
      </div>
      <div className="text-[14px] text-textItemBlur">
        {t(
          'deleting_your_account_description',
          'We are removing your channels and posts, this can take a while. Please don’t close this window.'
        )}
      </div>
    </div>
  );

  if (isLink) {
    return (
      <>
        {loadingOverlay}
        <button
          type="button"
          disabled={checking || loading}
          className="cursor-pointer flex items-center gap-[8px] text-red-400 hover:text-red-500 text-[14px]"
          onClick={deleteAccount}
        >
          <TrashIcon size={16} />
          <span>{t('delete_account', 'Delete Account')}</span>
        </button>
      </>
    );
  }

  return (
    <div className="my-[16px] mt-[16px] bg-sixth border-fifth border rounded-[4px] p-[24px] flex flex-col gap-[24px]">
      {loadingOverlay}
      <div className="mt-[4px]">{t('delete_account', 'Delete Account')}</div>
      <div className="flex items-center justify-between">
        <div className="flex flex-col">
          <div className="text-[14px]">
            {t('delete_your_account', 'Delete your account')}
          </div>
          <div className="text-[12px] text-textItemBlur">
            {t(
              'delete_account_description',
              'Your account, organizations and channels will be deleted permanently'
            )}
          </div>
        </div>
        <Button
          className="!bg-red-800"
          loading={checking || loading}
          disabled={checking || loading}
          onClick={deleteAccount}
        >
          {t('delete_account', 'Delete Account')}
        </Button>
      </div>
    </div>
  );
};

export default DeleteAccountComponent;
