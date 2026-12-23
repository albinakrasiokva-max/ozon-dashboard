import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowCalc } from '../lib/ozonDigest.js';
import { accrualsDataset } from '../lib/ozonReports.js';

const html = readFileSync(new URL('../ozon.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const period = { from: '2026-01-01', to: '2026-01-31' };
const ds = (type, data, p = period) => ({ type, period: p, loadedAt: '2026-02-01', data });
const item = (sku, sold = {}, fees = {}) => ({
  sku, name: 'Тест ' + sku, sold: { soldQty: 0, retQty: 0, soldAmt: 0, soldLoyal: 0, retAmt: 0, retLoyal: 0, ...sold }, fees
});
const acc = (items, data = {}) => ds('accruals', { items: Object.fromEntries(items.map(it => [it.sku, it])), hasSales: items.some(it => it.sold.soldQty), unassigned: {}, ...data });
const perf = ds('ads', { campaigns: [{ sku: 1, spend: 900, sales: 1000, impr: 1000, clicks: 50 }] });
const model = (datasets, costs = { 1: 90 }, pk = 'all') => {
  const ctx = vm.createContext({ localStorage: { getItem: () => null }, console });
  scripts.forEach((src, i) => { const script = new vm.Script(src); if (i < 3) script.runInContext(ctx); });
  ctx.input = { datasets, costs, pk };
  return vm.runInContext(`S.datasets = input.datasets; S.costs = Object.fromEntries(Object.entries(input.costs).map(([sku,v])=>[sku,{v}]));
    S.settings.rates.tax = 6; const M = buildModel(input.pk);
    ({ M, F: moneyOf(M), W: windowProfit(M), U: M.byId[1] ? unitRow(M.byId[1]) : null })`, ctx);
};
test('финансовые начисления, не Performance; подписка отдельно; SKU без продаж в прибыли', () => {
  const a = acc([item(1, { soldQty: 2, soldAmt: 1000, soldLoyal: 100 }, { commission: 300, logistics: 100, ads: 100 }), item(2, {}, { storage: 30 })], { adsOther: 200, adsSub: 50 });
  const { M, F, W, U } = model([a, perf]);
  assert.equal(M.totals.ads, 300);
  assert.equal(M.adsCat.spend, 900);
  assert.equal(F.subscription, 50);
  assert.equal(M.byId[2].profit, -30);
  assert.equal(M.byId[1].profit, 1000 - 180 - 200 - 100 - 300 - 50 - 60);
  assert.equal(M.totals.profit, 80);
  assert.equal(F.profit, 80); assert.equal(W.profit, 80);
  assert.equal(F.afterTax - F.cogs, F.profit);
  assert.equal(U.price - U.cost - U.acq - U.log - U.stor - U.ads - U.comm - U.tax - U.retpen - U.other, M.byId[1].ppu);
  const telegram = windowCalc({ accruals: a }, perf, { costs: { 1: 90 }, tax: 6 });
  assert.equal(telegram.profit, 80);
});
test('нет продаж: общие удержания, подписка и реклама не теряются', () => {
  const a = acc([item(2, {}, { storage: 12 })], { unassigned: { logistics: 11, ads: 8 }, adsOther: 40, adsByCamp: { 1: 20 }, adsSub: 9 });
  const { M, F, W } = model([a, perf]);
  assert.equal(M.totals.ads, 68); assert.equal(M.totals.profit, -100);
  assert.equal(F.profit, -100); assert.equal(W.profit, -100);
  assert.equal(windowCalc({ accruals: a }, perf, { costs: {}, tax: 6 }).profit, -100);
});
test('отсутствие себестоимости помечается как частичный расчёт; возврат отражается', () => {
  const a = acc([item(1, { retQty: 1, retAmt: 300 }, { logistics: 20 }), item(2, {}, { storage: 8 }), item(3, { soldQty: 1, soldAmt: 500 }, { commission: 100 })]);
  const { M, F, W } = model([a]);
  assert.equal(M.byId[1].profit, -230);
  assert.equal(M.totals.partial, true); assert.equal(F.profit, -238); assert.equal(W.profit, -238);
});
test('расход из Performance используется только как оценка непересекающегося периода', () => {
  const a = acc([item(1, { soldQty: 1, soldAmt: 500 }, { ads: 12 })]);
  const b = ds('ads', perf.data, { from: '2026-02-01', to: '2026-02-28' });
  const { M } = model([a, perf, b]);
  assert.equal(M.totals.ads, 912); assert.match(M.adSource, /оценка/);
  assert.equal(model([a, perf], {}, '2026-01').M.totals.ads, 12);
  assert.equal(model([perf]).M.totals.ads, 900);
});
test('подписка с SKU классифицируется отдельно от рекламы', () => {
  const a = accrualsDataset([{ operation_type_name: 'Подписка Premium', amount: -50, items: [{ sku: 1 }] }], period);
  assert.equal(a.data.adsSub, 50); assert.equal(a.data.items[1].fees.ads, 0);
});
