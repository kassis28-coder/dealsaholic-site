import test from 'node:test';
import assert from 'node:assert/strict';
import { repairLegacyEmailPrice } from '../netlify/functions/get-deals.mjs';

test('repairs only matching truncated legacy email prices', () => {
  const deal = {source:'email', title:'Blue American Mahjong Game Set $59.9(Reg. $99.99)', price:'$9', originalPrice:'$99.99', discountPercent:95};
  assert.deepEqual(repairLegacyEmailPrice(deal), {...deal, price:'$59.90', discountPercent:40});
  assert.equal(repairLegacyEmailPrice({...deal, price:'$59.90'}).price, '$59.90');
  assert.equal(repairLegacyEmailPrice({...deal, price:'$12'}).price, '$12');
  assert.equal(repairLegacyEmailPrice({...deal, source:'submission'}).price, '$9');
  assert.equal(repairLegacyEmailPrice({source:'email', title:'Gloves $8.4-9.4(Reg. $16.99-18.99)', price:'$4'}).price, '$8.40');
});
