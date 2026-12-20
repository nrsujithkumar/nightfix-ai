import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Both files in the disposable checkout are parsed as data; none of its code executes.
const { discountPercent } = JSON.parse(readFileSync('cart.json', 'utf8'));
const cases = JSON.parse(readFileSync('tests/cart-cases.json', 'utf8'));
const total = (subtotal) => Math.round(subtotal * (100 - discountPercent)) / 100;

test('the configured discount reduces a subtotal of 100 to 90', () => {
  assert.equal(discountPercent, 10);
  assert.equal(total(100), 90);
});

test('the checked-in cart cases pass', () => {
  assert.ok(Array.isArray(cases) && cases.length > 0 && cases.length <= 100);
  for (const { subtotal, expected } of cases) {
    assert.ok(Number.isFinite(subtotal) && Number.isFinite(expected));
    assert.equal(total(subtotal), expected);
  }
});
