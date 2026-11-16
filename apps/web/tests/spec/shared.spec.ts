import { describe, expect, it } from 'vitest';
import { healthResponseSchema } from '@engageed/shared';

describe('@engageed/shared', () => {
  it('resolves from the web app', () => {
    expect(healthResponseSchema.parse({ status: 'ok' })).toEqual({ status: 'ok' });
  });
});
