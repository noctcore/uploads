import { expect, test } from 'vitest';

import * as pkg from '../src/index';

test('the package shell exports nothing yet', () => {
  expect(Object.keys(pkg)).toEqual([]);
});
