/** @jest-environment jsdom */

import 'reflect-metadata';
import { act, render } from '@testing-library/react';
import type { Integrations } from '../../../launches/calendar.context';
import { useLaunchStore } from '../../store';
import TelegramProvider from '../telegram/telegram.provider';
import YoutubeProvider from './youtube.provider';

const mockVariables = { youtubeCommentsEnabled: false };
jest.mock('@gitroom/react/helpers/variable.context', () => ({
  useVariables: () => mockVariables,
}));
jest.mock('@gitroom/react/translation/get.transation.service.client', () => ({
  useT: () => (_key: string, fallback: string) => fallback,
}));
jest.mock('@gitroom/helpers/utils/custom.fetch', () => ({
  useFetch: () => jest.fn(),
}));
jest.mock('swr', () => () => ({}));
jest.mock('../../../launches/general.preview.component', () => ({}));
jest.mock('../../../launches/internal.channels', () => ({}));
jest.mock('../../../launches/automation.select.component', () => ({}));
jest.mock('../../../automations/use.automations', () => ({
  useAutomationTypes: () => ({}),
}));
jest.mock('../../media.settings.section', () => ({
  useMediaSettingsValues: () => [],
}));
jest.mock('@gitroom/react/helpers/safe.image', () => () => null);
jest.mock('../../../ui/platform.icon.component', () => ({
  PlatformIcon: () => null,
}));
jest.mock('../medium/medium.tags', () => ({ MediumTags: () => null }));

const root = { id: 'video', content: 'Description', delay: 0, media: [] };
const reply = { id: 'reply', content: 'First comment', delay: 10, media: [] };

beforeEach(() => useLaunchStore.getState().reset());

it.each([
  { enabled: false, missing: [], allowed: false },
  { enabled: true, missing: undefined, allowed: false },
  { enabled: true, missing: [{ key: 'youtube-comments' }], allowed: false },
  { enabled: true, missing: [], allowed: true },
])(
  'filters only the YouTube payload for enabled=$enabled and missing=$missing',
  async ({ enabled, missing, allowed }) => {
    mockVariables.youtubeCommentsEnabled = enabled;
    const store = useLaunchStore.getState();
    store.setGlobalValue([root, reply]);
    store.addOrRemoveSelectedIntegration(
      {
        id: 'yt',
        identifier: 'youtube',
        missingFeatures: missing,
      } as Integrations,
      { title: 'Video', type: 'public' }
    );
    store.addOrRemoveSelectedIntegration(
      { id: 'tg', identifier: 'telegram' } as Integrations,
      {}
    );
    const [youtube, telegram] = useLaunchStore.getState().selectedIntegrations;
    render(
      <>
        <YoutubeProvider id="yt" ref={youtube.ref} />
        <TelegramProvider id="tg" ref={telegram.ref} />
      </>
    );
    const expected = allowed ? [root, reply] : [root];
    expect(youtube.ref.current.getValues().values).toEqual(expected);
    expect(telegram.ref.current.getValues().values).toEqual([root, reply]);
    await act(async () => {
      expect((await youtube.ref.current.isValid()).values).toEqual(expected);
      expect((await telegram.ref.current.isValid()).values).toEqual([
        root,
        reply,
      ]);
    });
    const local = { ...root, content: 'YouTube only' };
    act(() => store.addInternalValue(0, 'yt', [local, reply]));
    const expectedLocal = allowed ? [local, reply] : [local];
    expect(youtube.ref.current.getValues().values).toEqual(expectedLocal);
    await act(async () => {
      expect((await youtube.ref.current.isValid()).values).toEqual(
        expectedLocal
      );
    });
    expect(useLaunchStore.getState().internal[0].integrationValue).toEqual([
      local,
      reply,
    ]);
    expect(useLaunchStore.getState().global).toEqual([root, reply]);
    expect(useLaunchStore.getState().comments).toBe(true);

    // A reconnect must restore the original thread without retyping it.
    act(() => {
      useLaunchStore.setState({
        selectedIntegrations: [
          {
            ...youtube,
            integration: { ...youtube.integration, missingFeatures: [] },
          },
          telegram,
        ],
      });
    });
    expect(youtube.ref.current.getValues().values).toEqual(
      enabled ? [local, reply] : [local]
    );
  }
);
