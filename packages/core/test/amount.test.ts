import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decimalFromUnits, unitsFromDecimal } from '../src/index.ts';

test('amounts: a decimal string becomes smallest units exactly', () => {
  assert.equal(unitsFromDecimal('0.01', 6), '10000');
  assert.equal(unitsFromDecimal('1', 6), '1000000');
  assert.equal(unitsFromDecimal('0.000001', 6), '1');
  assert.equal(unitsFromDecimal('0', 6), '0');
  assert.equal(unitsFromDecimal('007.50', 2), '750');
  assert.equal(unitsFromDecimal('12', 0), '12');
  // Values a float cannot hold exactly.
  assert.equal(unitsFromDecimal('0.1', 18), '100000000000000000');
  assert.equal(unitsFromDecimal('123456789012345678901234567890.123456', 6), '123456789012345678901234567890123456');
});

test('amounts: anything that is not a plain decimal string is refused', () => {
  for (const bad of ['', ' 1', '1 ', '-1', '+1', '1e3', '0x10', '1,5', '.5', '5.', '1.2.3', 'NaN', 'one']) {
    assert.throws(() => unitsFromDecimal(bad, 6), /plain decimal/, JSON.stringify(bad));
  }
  assert.throws(() => unitsFromDecimal(0.01 as unknown as string, 6), /plain decimal/, 'a number is not accepted: no floats');
  assert.throws(() => unitsFromDecimal('0.0000001', 6), /more than 6 decimal places/);
  assert.throws(() => unitsFromDecimal('1', 1.5), /decimals/);
});

test('amounts: smallest units are written back as a decimal exactly', () => {
  assert.equal(decimalFromUnits('10000', 6), '0.01');
  assert.equal(decimalFromUnits('1000000', 6), '1');
  assert.equal(decimalFromUnits('1', 6), '0.000001');
  assert.equal(decimalFromUnits('0', 6), '0');
  assert.equal(decimalFromUnits('19710000', 6), '19.71');
  assert.equal(decimalFromUnits('12', 0), '12');
  assert.throws(() => decimalFromUnits('1.5', 6), /integer string/);
  for (const amount of ['0.01', '19.71', '1', '0.000001', '123456789.5']) {
    assert.equal(decimalFromUnits(unitsFromDecimal(amount, 6), 6), amount);
  }
});
