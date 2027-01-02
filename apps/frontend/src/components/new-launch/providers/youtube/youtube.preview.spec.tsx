/** @jest-environment jsdom */

import { render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import type { Integrations } from '../../../launches/calendar.context';
import { IntegrationContext } from '../../../launches/helpers/use.integration';
import { newDayjs } from '../../../layout/set.timezone';
import { youtubeComments, YoutubePreview } from './youtube.preview';

const mockVariables = { youtubeCommentsEnabled: false };
jest.mock('@gitroom/react/helpers/variable.context', () => ({
  useVariables: () => mockVariables,
}));

function Preview({ channel }: { channel: Integrations }) {
  const form = useForm();
  return (
    <IntegrationContext.Provider
      value={{
        integration: channel,
        allIntegrations: [channel],
        date: newDayjs(),
        value: [{ content: 'Video description' }, { content: 'First comment' }],
      }}
    >
      <FormProvider {...form}>
        <YoutubePreview />
      </FormProvider>
    </IntegrationContext.Provider>
  );
}

it.each([
  [false, '', false],
  [true, 'youtube-comments', false],
  [true, 'analytics', 'no-media'],
  [true, '', 'no-media'],
] as const)(
  'limits YouTube comments by runtime setting %s and missing grant "%s"',
  (enabled, missing, mode) => {
    mockVariables.youtubeCommentsEnabled = enabled;
    const channel = {
      identifier: 'youtube',
      missingFeatures: missing ? [{ key: missing }] : [],
    } as Integrations;
    expect(youtubeComments(mockVariables, channel)).toBe(mode);
    render(<Preview channel={channel} />);
    expect(screen.getByText('Video description')).toBeTruthy();
    expect(!!screen.queryByText('First comment')).toBe(!!mode);
  }
);
