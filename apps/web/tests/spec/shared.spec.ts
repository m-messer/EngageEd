import { describe, expect, it } from 'vitest';
import { healthOkResponseSchema } from '@engageed/shared';

describe('@engageed/shared', () => {
  it('resolves from the web app', () => {
    const body = { status: 'ok', checks: { postgres: 'ok', redis: 'ok' } };

    expect(healthOkResponseSchema.parse(body)).toEqual(body);
  });
});
