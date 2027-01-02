'use client';

import { FC, ReactNode, useCallback, useMemo, useState } from 'react';
import useSWR from 'swr';
import clsx from 'clsx';
import { Button } from '@gitroom/react/form/button';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';

const SWR_OPTIONS = {
  refreshWhenHidden: false,
  refreshWhenOffline: false,
  revalidateOnFocus: false,
  revalidateIfStale: false,
  revalidateOnMount: true,
  revalidateOnReconnect: false,
  refreshInterval: 0,
  shouldRetryOnError: false,
};

// The callback page and the in-app picker share the same save response.
// A multi-page save can return HTTP 201 with some or all pages rejected.
export const readPageSaveResult = async (response: Response, count = 1) => {
  const result = await response.json().catch(() => null);
  const failed = Array.isArray(result?.failed) ? result.failed : [];
  const reason = result?.message || result?.msg || failed[0]?.error;
  const message = Array.isArray(reason) ? reason.join(', ') : reason;
  const error =
    typeof message === 'string' && message
      ? message
      : 'Failed to save channel configuration';
  const rejected =
    !response.ok ||
    failed.length >= count ||
    (!failed.length && result?.success !== true);
  return { rejected, failed: failed.length, error };
};

export interface ContinueProviderProps {
  onSave: (data: any) => Promise<void>;
  existingId: string[];
  initialData?: any[];
  isSaving?: boolean;
  // Shows a "Back to Postiz" button in the empty state — used by the
  // full-page OAuth landing flow, which has no dialog to close
  onBack?: () => void;
  // Lets several pages be picked when the provider supports it: up to maxNew
  // pages that are not channels yet (no cap when undefined), while a page in
  // connectedIds is already a channel of the workspace (a reconnect) and
  // takes no slot. channelQuota only shows the plan's quota line, its used
  // counts the workspace's channels without the one this login holds.
  allowMultiple?: boolean;
  maxNew?: number;
  connectedIds?: string[];
  channelQuota?: { used: number; total: number };
}

export interface EmptyStateMessage {
  key: string;
  text: string;
}

export interface DisabledItemMessage {
  caption: EmptyStateMessage;
  tooltip: EmptyStateMessage;
}

export interface ContinueProviderConfig<TItem, TSelection> {
  endpoint: string;
  swrKey: string;
  titleKey: string;
  titleDefault: string;
  titleMultipleKey?: string;
  titleMultipleDefault?: string;
  emptyStateMessages: EmptyStateMessage[];
  // Returns why an item can't be selected (rendered muted with a caption
  // and an info tooltip), or undefined when it is selectable
  getDisabledMessage?: (item: TItem) => DisabledItemMessage | undefined;
  getSelectionValue: (item: TItem) => TSelection;
  transformSaveData: (selection: TSelection) => any;
  renderItem: (item: TItem, isSelected: boolean) => ReactNode;
  isSelected: (item: TItem, selection: TSelection | null) => boolean;
  getItemId: (item: TItem) => string;
  // the provider saves several pages of one login (multiAdd)
  multiple?: boolean;
}

export function withContinueProvider<TItem, TSelection>(
  config: ContinueProviderConfig<TItem, TSelection>
): FC<ContinueProviderProps> & { multiple: boolean } {
  const {
    endpoint,
    swrKey,
    titleKey,
    titleDefault,
    titleMultipleKey,
    titleMultipleDefault,
    emptyStateMessages,
    getDisabledMessage,
    getSelectionValue,
    transformSaveData,
    renderItem,
    isSelected,
    getItemId,
    multiple,
  } = config;

  const usePageList = (initialData?: TItem[]) => {
    const { get } = useCustomProviderFunction();
    const { integration } = useIntegration();
    const loadData = useCallback(async () => {
      const pages = await get(endpoint);
      // A failed provider call can also return HTTP 201 with false.
      if (
        !Array.isArray(pages) ||
        pages.some((page) => page == null || getItemId(page) == null)
      ) {
        throw new Error('Invalid provider page list');
      }
      return pages;
    }, [get]);
    return useSWR<TItem[]>(
      initialData ? null : [swrKey, integration?.id],
      loadData,
      SWR_OPTIONS
    );
  };

  const ContinueProviderComponent = (props: ContinueProviderProps) => {
    const {
      onSave,
      existingId,
      initialData,
      isSaving,
      onBack,
      allowMultiple,
      maxNew,
      connectedIds,
      channelQuota,
    } = props;
    const t = useT();
    const isMultiple = !!multiple && !!allowMultiple;
    const isNew = useCallback(
      (item: TItem) => !connectedIds?.includes(String(getItemId(item))),
      [connectedIds]
    );
    const [selections, setSelections] = useState<TSelection[]>([]);
    const itemSelected = useCallback(
      (item: TItem) => selections.some((value) => isSelected(item, value)),
      [selections]
    );

    const { data, isLoading, error, isValidating, mutate } =
      usePageList(initialData);

    const filteredData = useMemo(() => {
      const items: TItem[] = initialData ?? data ?? [];
      return items.filter(
        (item) => !existingId.includes(String(getItemId(item)))
      );
    }, [initialData, data, existingId]);

    const newSelected = useMemo(
      () =>
        filteredData.filter((item) => itemSelected(item) && isNew(item)).length,
      [filteredData, itemSelected, isNew]
    );

    const handleSelect = useCallback(
      (item: TItem) => () => {
        if (!isMultiple) {
          setSelections([getSelectionValue(item)]);
          return;
        }
        setSelections((current) =>
          current.some((value) => isSelected(item, value))
            ? current.filter((value) => !isSelected(item, value))
            : isNew(item) && maxNew !== undefined && newSelected >= maxNew
            ? current
            : [...current, getSelectionValue(item)]
        );
      },
      [isMultiple, maxNew, newSelected, isNew]
    );

    const handleSave = useCallback(async () => {
      if (isSaving || !selections.length) {
        return;
      }
      await onSave(
        isMultiple
          ? { pages: selections.map(transformSaveData) }
          : transformSaveData(selections[0])
      );
    }, [onSave, selections, isMultiple, isSaving]);

    const hasDisabled = useMemo(
      () => filteredData.some((item) => !!getDisabledMessage?.(item)),
      [filteredData]
    );

    if (error) {
      return (
        <div className="flex flex-col items-center justify-center gap-[24px] h-[300px] text-center">
          <div role="alert">
            {t(
              'could_not_connect_to_platform',
              'Could not connect to the platform'
            )}
          </div>
          <Button
            type="button"
            onClick={() => void mutate()}
            disabled={isValidating}
            loading={isValidating}
          >
            {t('try_again', 'Try again')}
          </Button>
        </div>
      );
    }

    if (!isLoading && !filteredData.length) {
      return (
        <div className="text-center flex flex-col justify-center items-center text-[18px] leading-[26px] h-[300px]">
          {emptyStateMessages.map((msg, index) => (
            <span key={msg.key}>
              {t(msg.key, msg.text)}
              {index < emptyStateMessages.length - 1 && (
                <>
                  <br />
                  <br />
                </>
              )}
            </span>
          ))}
          {!!onBack && (
            <div className="mt-[24px]">
              <Button type="button" onClick={onBack}>
                {t('back_to_postiz', 'Back to Postiz')}
              </Button>
            </div>
          )}
        </div>
      );
    }

    return (
      <div className="flex flex-col gap-[20px]">
        <div>
          {isMultiple && titleMultipleKey
            ? t(titleMultipleKey, titleMultipleDefault!)
            : t(titleKey, titleDefault)}
        </div>
        {isMultiple && !!channelQuota && (
          <div className="flex justify-between text-[14px]">
            <span>
              {t(
                'existing_channels_plan_quota',
                'Existing Channels / Plan Channel Quota'
              )}
            </span>
            <span>
              {channelQuota.used + newSelected} / {channelQuota.total}
            </span>
          </div>
        )}
        <div className="grid grid-cols-3 justify-items-center select-none cursor-pointer gap-[10px]">
          {filteredData.map((item) => {
            const disabled = getDisabledMessage?.(item);
            const selected = itemSelected(item);
            const full =
              isMultiple &&
              !selected &&
              isNew(item) &&
              maxNew !== undefined &&
              newSelected >= maxNew;
            return (
              <div
                key={getItemId(item)}
                className={clsx(
                  'flex flex-col w-full text-center gap-[10px] border border-input p-[10px] rounded-[8px]',
                  disabled || full || isSaving
                    ? 'opacity-50 cursor-not-allowed'
                    : 'hover:bg-seventh',
                  selected && 'bg-seventh border-primary'
                )}
                aria-disabled={!!disabled || full || !!isSaving}
                onClick={
                  disabled || full || isSaving ? undefined : handleSelect(item)
                }
                {...(full
                  ? {
                      'data-tooltip-id': 'tooltip',
                      'data-tooltip-place': 'bottom',
                      'data-tooltip-content': t(
                        'no_channels_left_in_plan',
                        'There are no channels left in your plan for another page'
                      ),
                    }
                  : {})}
              >
                {renderItem(item, selected)}
                {!!disabled && (
                  <div className="flex items-center justify-center gap-[6px] text-[12px]">
                    <span>
                      {t(disabled.caption.key, disabled.caption.text)}
                    </span>
                    <button
                      type="button"
                      className="cursor-pointer"
                      data-tooltip-id="tooltip"
                      data-tooltip-place="bottom"
                      data-tooltip-content={t(
                        disabled.tooltip.key,
                        disabled.tooltip.text
                      )}
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <circle cx="12" cy="12" r="10" />
                        <line x1="12" y1="16" x2="12" y2="12" />
                        <line x1="12" y1="8" x2="12.01" y2="8" />
                      </svg>
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="flex gap-[10px]">
          <Button
            disabled={!selections.length || isSaving}
            loading={isSaving}
            onClick={handleSave}
          >
            {t('save', 'Save')}
          </Button>
          {!!onBack && hasDisabled && (
            <Button
              type="button"
              secondary={true}
              onClick={onBack}
              disabled={isSaving}
            >
              {t('back_to_postiz', 'Back to Postiz')}
            </Button>
          )}
        </div>
      </div>
    );
  };

  // read by the hosts, which word their own texts for several pages
  return Object.assign(ContinueProviderComponent, { multiple: !!multiple });
}
