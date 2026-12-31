'use client';

import { FC, useCallback, useEffect, useState } from 'react';
import useSWRMutation from 'swr/mutation';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { LoadingComponent } from '@gitroom/frontend/components/layout/loading';
import { Button } from '@gitroom/react/form/button';
import {
  type DeleteAccountInfo,
  isDeleteAccountInfo,
  useDeleteAccountConfirm,
} from '@gitroom/frontend/components/settings/delete-account.component';

type DeletionLink =
  | { deleted: boolean; valid: false }
  | (DeleteAccountInfo & {
      deleted: false;
      valid: true;
      expires: string;
      email: string;
      providerName?: string;
    });

// The token proves access without signing in. Keep it out of the SWR cache.
const useDeletionLink = () => {
  const fetch = useFetch();
  return useSWRMutation<DeletionLink, Error, string, string>(
    '/public/delete-account-link',
    async (path, { arg: token }) => {
      const response = await fetch(path, {
        method: 'POST',
        body: JSON.stringify({ token }),
      });
      const data = response.ok && (await response.json());
      if (data?.valid === false && typeof data.deleted === 'boolean') {
        return data;
      }
      if (
        data?.valid !== true ||
        data.deleted !== false ||
        typeof data.email !== 'string' ||
        !data.email ||
        typeof data.expires !== 'string' ||
        !Number.isFinite(Date.parse(data.expires)) ||
        !isDeleteAccountInfo(data)
      ) {
        throw new Error('Could not verify deletion link');
      }
      return data;
    }
  );
};

interface DeletionLinkProps {
  token: string;
  logged: boolean;
}

export const DeleteAccountLink: FC<DeletionLinkProps> = (props) => (
  <DeleteAccountLinkForm key={props.token} {...props} />
);

const DeleteAccountLinkForm: FC<DeletionLinkProps> = ({ token, logged }) => {
  const fetch = useFetch();
  const t = useT();
  const confirmDelete = useDeleteAccountConfirm();
  const { trigger, data: link, error: loadError } = useDeletionLink();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [deleted, setDeleted] = useState(false);

  useEffect(() => {
    void trigger(token, { throwOnError: false });
  }, [token, trigger]);

  const deleteAccount = useCallback(async () => {
    if (!link?.valid || !(await confirmDelete(link))) {
      return;
    }

    setDeleting(true);
    const response = await fetch('/public/delete-account-link/delete', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }).catch(() => null);

    if (!response || (response.status !== 200 && response.status !== 201)) {
      const data = await response?.json().catch(() => ({ message: '' }));
      setDeleting(false);
      setError(
        (typeof data?.message === 'string' && data.message) ||
          t('could_not_delete_account', 'Could not delete your account')
      );
      return;
    }

    setDeleted(true);
  }, [token, link, confirmDelete, fetch, t]);

  if (!link && !loadError) {
    return <LoadingComponent />;
  }

  const methods: Record<string, string> = {
    LOCAL: t('auth_method_local', 'Email and password'),
    GITHUB: t('auth_method_github', 'GitHub'),
    GOOGLE: t('auth_method_google', 'Google'),
    APPLE: t('auth_method_apple', 'Apple'),
    FARCASTER: t('auth_method_farcaster', 'Farcaster'),
    WALLET: t('auth_method_wallet', 'Wallet'),
    GENERIC: t('auth_method_generic', 'Single sign-on'),
  };

  const linkError = loadError
    ? t(
        'could_not_verify_deletion_link',
        'Could not verify your deletion link. Try opening it again.'
      )
    : !link?.valid && !link?.deleted
    ? t(
        'deletion_link_request_another',
        'This deletion link is invalid or has expired. Contact support for a new link.'
      )
    : '';

  return (
    <div className="text-newTextColor fixed start-0 top-0 w-full h-full flex justify-center items-center p-[20px]">
      <div className="flex flex-col items-center gap-[16px] max-w-[420px] p-[24px] rounded-[12px] bg-newBgColorInner border border-newTableBorder text-center">
        {link?.valid && !deleted && !error && !loadError && (
          <>
            <div className="text-[14px] font-[600]">
              {t('deletion_link_account', 'Account to delete: {{account}}', {
                account: `${link.email}${
                  link.providerName && methods[link.providerName]
                    ? ` (${methods[link.providerName]})`
                    : ''
                }`,
                interpolation: { escapeValue: false },
              })}
            </div>
            <div className="text-[14px]">
              {t(
                'deletion_link_expires_at',
                'This deletion link is valid until {{date}}. If it expires, contact support for a new link.',
                {
                  date: new Date(link.expires).toLocaleString(undefined, {
                    dateStyle: 'medium',
                    timeStyle: 'short',
                  }),
                  interpolation: { escapeValue: false },
                }
              )}
            </div>
            <Button
              onClick={deleteAccount}
              loading={deleting}
              disabled={deleting}
              className="!bg-red-700 rounded-[4px]"
            >
              {t('delete_account', 'Delete Account')}
            </Button>
          </>
        )}
        {link?.deleted && (
          <div className="text-[16px]">
            {t(
              'account_already_deleted',
              'This account has already been deleted.'
            )}
          </div>
        )}
        {deleted && (
          <div className="text-[16px]">
            {t('account_deleted', 'Your account has been deleted.')}
          </div>
        )}
        {(linkError || error) && (
          <>
            <div className="text-[14px]">{error || linkError}</div>
            <Button
              onClick={() =>
                (window.location.href = logged ? '/' : '/auth/login')
              }
              className="rounded-[4px]"
            >
              {logged
                ? t('go_to_dashboard', 'Go to dashboard')
                : t('sign_in', 'Sign In')}
            </Button>
          </>
        )}
      </div>
    </div>
  );
};
