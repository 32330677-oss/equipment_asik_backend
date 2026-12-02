// P45 — monthly card "Pay overtime: days off only" (overtime_scope 'OffDays', decision of 2 Dec 2026), pure engine.
// EQ-0048 Day as the example: 1,080 / month, 10 h per day, Fridays off, November 2026 = 26 working days,
// hourly price 1080 / 26 / 10 = 4.1538. Hours worked on Fridays first cover the missing hours of the month, the rest is
// paid as overtime; extra hours of working days are never paid (they cover what is still missing only when the Admin
// decides). Cards with scope 'All' (every card that existed before) are billed exactly as before.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const h = require('./helpers');
const { ok, standardFleet, A } = require('./fixtures');
const BD = require('../utils/businessDate');

BD.setClock(() => new Date(Date.UTC(2026, 10, 20, 9, 0, 0))); // 2026-11-20: all of October can be typed
const E = require('../services/equipment/equipmentBillingEngine');
const { monthsFromDays } = require('../services/equipment/eqPayrollService');

const pad = (x) => String(x).padStart(2, '0');
const wk = (d) => new Date(`${d}T00:00:00Z`).getUTCDay();
const all = Array.from({ length: 30 }, (_, i) => `2026-11-${pad(i + 1)}`);
const working = all.filter((d) => wk(d) !== 5);
const fridays = all.filter((d) => wk(d) === 5);
const W = (d, h) => ({ eq_attendance_id: d, record_date: d, day_status: 'Working', gross_minutes: Math.round(h * 60), break_minutes: 0, breakdown_minutes: 0, standby_minutes: 0 });
const card = (scope, ot = true, otRate = null) => ({ billing_mode: 'Monthly', monthly_rate: 1080, standard_hours_per_day: 10, breakdown_billable_pct: 0,
  break_policy: 'Paid', overtime_enabled: ot, overtime_rate: otRate, ...(scope ? { overtime_scope: scope } : {}) });
const months = (days) => monthsFromDays(days, card('All'), 5);
const bill = (rows, c, extra = {}) => E.billItem(rows, c, { months: months(all), ...extra });
const line = (r, t) => r.lines.find((l) => l.line_type === t);
// a month: every working day 10 h unless changed, plus the given Friday hours
const month = (changes = {}, fri = []) => [
  ...working.map((d) => (d in changes ? changes[d] : W(d, 10))).filter(Boolean),
  ...fri.map(([i, h]) => W(fridays[i], h)),
];

test('November 2026 has 26 working days', () => {
  assert.strictEqual(working.length, 26);
  assert.strictEqual(months(all)[0].assignedWorkingDays, 26);
});

test('full month, no Friday: 1,080 whatever the choice', () => {
  for (const c of [card('All', false), card('All'), card('OffDays')]) assert.strictEqual(bill(month(), c).net_cents, 108000);
});

test('full month + two Fridays of 10 h: days off only pays the 20 h = 1,163.08', () => {
  const rows = month({}, [[0, 10], [1, 10]]);
  assert.strictEqual(bill(rows, card('All', false)).net_cents, 108000, 'No: not paid');
  assert.strictEqual(bill(rows, card('All')).net_cents, 116308, 'All extra hours: paid');
  const r = bill(rows, card('OffDays'));
  assert.strictEqual(r.net_cents, 116308);
  assert.strictEqual(line(r, 'Overtime').quantity, 20);
  assert.match(line(r, 'Overtime').note, /days off/);
  assert.strictEqual(r.monthly_details[0].offday_paid_hours, 20);
});

test('half a Friday (5 h) = 1,100.77', () => {
  assert.strictEqual(bill(month({}, [[0, 5]]), card('OffDays')).net_cents, 110077);
});

test('long working days only (11 h each, 26 h extra): days off only pays nothing more', () => {
  const rows = working.map((d) => W(d, 11));
  assert.strictEqual(bill(rows, card('OffDays')).net_cents, 108000);
  assert.strictEqual(bill(rows, card('All')).net_cents, 108000 + 10800, 'All extra hours pays the 26 h');
  assert.strictEqual(bill(rows, card('OffDays')).monthly_details[0].unpaid_extra_hours, 26);
});

test('absent one day + one Friday of 10 h: the Friday covers it = 1,080', () => {
  const r = bill(month({ [working[3]]: { record_date: working[3], day_status: 'Absent' } }, [[0, 10]]), card('OffDays'));
  assert.strictEqual(r.net_cents, 108000);
  assert.strictEqual(line(r, 'ExtraHoursOffset').quantity, 10);
  assert.strictEqual(line(r, 'Overtime'), undefined);
});

test('16 h missing + 20 h of Fridays: 16 cover, 4 paid = 1,096.62 (with or without the Admin offset)', () => {
  const changes = Object.fromEntries(working.slice(0, 8).map((d) => [d, W(d, 8)]));
  const rows = month(changes, [[0, 10], [1, 10]]);
  for (const offset of [false, true]) {
    const r = bill(rows, card('OffDays'), { offset });
    assert.strictEqual(r.net_cents, 109662);
    assert.strictEqual(line(r, 'Overtime').quantity, 4);
    assert.strictEqual(r.monthly_details[0].offday_cover_hours, 16);
  }
  // overtime price 6 typed on the card: the 4 h left are paid at 6
  assert.strictEqual(bill(rows, card('OffDays', true, 6)).net_cents, 110400);
});

test('25 h missing, 20 h of Fridays, 5 h extra on working days: Admin offset covers the last 5 h', () => {
  const changes = Object.fromEntries(working.slice(0, 5).map((d) => [d, W(d, 5)])); // 25 h missing
  changes[working[10]] = W(working[10], 15); // 5 h extra on a working day
  const rows = month(changes, [[0, 10], [1, 10]]);
  const no = bill(rows, card('OffDays'));
  assert.strictEqual(no.net_cents, 108000 - 2077, '5 h still deducted');
  assert.strictEqual(no.monthly_details[0].offset_possible_hours, 5);
  const yes = bill(rows, card('OffDays'), { offset: true });
  assert.strictEqual(yes.net_cents, 108000);
  assert.strictEqual(yes.monthly_details[0].unpaid_extra_hours, 0);
});

test('the Friday hours are not used for a breakdown (vendor fault)', () => {
  const d = working[2];
  const rows = month({ [d]: { record_date: d, day_status: 'Breakdown', gross_minutes: 600, breakdown_minutes: 600 } }, [[0, 10]]);
  const r = bill(rows, card('OffDays'));
  assert.strictEqual(line(r, 'BreakdownDeduction').quantity, 10);
  assert.strictEqual(line(r, 'Overtime').quantity, 10);
});

test('scope missing or All = exactly the old result on many months', () => {
  const variants = [
    month(), month({}, [[0, 10], [1, 10]]), working.map((d) => W(d, 11)),
    month(Object.fromEntries(working.slice(0, 8).map((d) => [d, W(d, 8)])), [[0, 10], [1, 10]]),
    month({ [working[3]]: { record_date: working[3], day_status: 'Absent' } }, [[2, 7]]),
  ];
  for (const rows of variants) for (const ot of [true, false]) for (const offset of [false, true]) {
    const old = bill(rows, card(null, ot), { offset });
    const all_ = bill(rows, card('All', ot), { offset });
    assert.deepStrictEqual(all_, old);
    assert.strictEqual(old.monthly_details[0].overtime_scope, undefined);
  }
});

test('OffDays with overtime off behaves as overtime off', () => {
  const rows = month({}, [[0, 10]]);
  assert.deepStrictEqual(bill(rows, { ...card('OffDays', false) }), bill(rows, card('All', false)));
});

// two invoices in the month: 1-15 then 16-30 (ledger of what the first one used)
const used = (p) => ({ '2026-11': { offset_minutes: p.monthly_details[0].offset_minutes, overtime_minutes: p.monthly_details[0].overtime_minutes } });
const d1 = all.slice(0, 15);
test('two invoices: the parts add up to one invoice, a Friday is never paid twice', () => {
  const changes = Object.fromEntries(working.slice(15, 20).map((d) => [d, W(d, 8)])); // 10 h missing in the 2nd half
  const rows = month(changes, [[0, 10], [1, 10], [3, 6]]);
  const r1 = rows.filter((r) => r.record_date <= '2026-11-15'); const r2 = rows.filter((r) => r.record_date > '2026-11-15');
  const one = bill(rows, card('OffDays'));
  const p1 = E.billItem(r1, card('OffDays'), { months: months(d1) });
  const p2 = E.billItem(r2, card('OffDays'), { months: months(all), prev: { rows: r1, months: months(d1), used: used(p1) } });
  assert.strictEqual(line(p1, 'Overtime').quantity, 20, 'first half: no missing hours yet, both Fridays paid');
  assert.strictEqual(p1.net_cents + p2.net_cents, one.net_cents);
  // without the ledger (old snapshot) the parts still add up
  const q2 = E.billItem(r2, card('OffDays'), { months: months(all), prev: { rows: r1, months: months(d1) } });
  assert.strictEqual(p1.net_cents + q2.net_cents, one.net_cents);
});


// ---- through the API: the card keeps the choice, a real month with Friday rows (October 2026, Fridays 2, 9, 16, 23, 30)

let F;
const ACC = () => h.auth(h.T.accountant());
const S9 = () => h.auth(h.T.sup9());
const OCT_ALL = Array.from({ length: 31 }, (_, i) => `2026-10-${pad(i + 1)}`);
const apiCard = (m, body) => h.api().post(`/api/equipment/machines/${m.equipment_id}/rate-cards`).set(A())
  .send({ vendor_contract_id: F.contract.vendor_contract_id, effective_from: '2026-10-01', billing_mode: 'Monthly', monthly_rate: 1080,
    standard_hours_per_day: 10, break_policy: 'Paid', ...body });
const apiMachine = (plate) => ok(h.api().post('/api/equipment/machines').set(A()).send({ vendor_id: F.vendor.vendor_id, type_id: 4, plate_number: plate, make: 'BOBCAT' }));

before(async () => {
  await h.resetDatabase();
  F = await standardFleet();
  await h.query("UPDATE settings SET setting_value = 'false' WHERE setting_key = 'eq_finalize_requires_scan'");
  require('../services/settings').invalidate();
});
after(h.closePool);

test('API: overtime_scope saved, checked, kept by "change from a date"; old cards read All', async () => {
  const m = await apiMachine('OD-RULES');
  const c = await ok(apiCard(m, { overtime_enabled: true, overtime_scope: 'OffDays' }));
  assert.strictEqual(c.overtime_scope, 'OffDays');
  assert.strictEqual((await apiCard(await apiMachine('OD-H'), { billing_mode: 'Hourly', hourly_rate: 10, overtime_scope: 'OffDays' })).status, 400);
  assert.strictEqual((await apiCard(await apiMachine('OD-OFF'), { overtime_enabled: false, overtime_scope: 'OffDays' })).status, 400);
  const plain = await ok(apiCard(await apiMachine('OD-PLAIN'), { overtime_enabled: false }));
  assert.strictEqual(plain.overtime_scope, 'All', 'a card without the field = All (as every card before)');
  const rev = await ok(h.api().post(`/api/equipment/rate-cards/${c.rate_card_id}/revise`).set(A()).send({ effective_from: '2026-11-01', monthly_rate: 1200 }));
  assert.strictEqual(rev.overtime_scope, 'OffDays');
  const back = await ok(h.api().put(`/api/equipment/rate-cards/${rev.rate_card_id}`).set(A()).send({ overtime_enabled: false, overtime_scope: 'All' }));
  assert.strictEqual(back.overtime_scope, 'All');
});

test('API: October, every working day 10 h + two Fridays of 10 h -> 1080 + 20 h x 1080/26/10 = 1163.08', async () => {
  const run = async (plate, body) => {
    const m = await apiMachine(plate);
    await ok(apiCard(m, body));
    await ok(h.api().post('/api/equipment/deployments').set(A())
      .send({ equipment_id: m.equipment_id, site_id: 9, shift_type: 'Day', assigned_date: '2026-10-01', default_operator_id: F.op1.operator_id }));
    for (const d of OCT_ALL.filter((x) => wk(x) !== 5 || ['2026-10-09', '2026-10-16'].includes(x))) {
      await ok(h.api().post('/api/equipment/attendance/check-in').set(S9())
        .send({ equipment_id: m.equipment_id, site_id: 9, shift_type: 'Day', check_in_time: `${d} 07:00`, check_out_time: `${d} 17:00`, late_reason: 'typed from the signed sheet' }));
    }
    await h.query("UPDATE eq_attendance SET status = 'Approved' WHERE equipment_id = ?", [m.equipment_id]);
    const p = await ok(h.api().post('/api/equipment/payroll/preview').set(ACC())
      .send({ start_date: '2026-10-01', end_date: '2026-10-31', vendor_id: F.vendor.vendor_id, equipment_ids: [m.equipment_id] }));
    return p.items.find((i) => i.billing_mode === 'Monthly');
  };
  const offDays = await run('OD-FRI', { overtime_enabled: true, overtime_scope: 'OffDays' });
  assert.strictEqual(Number(offDays.net), 1163.08); // October 2026: 26 working days, 1080 + 20 x 4.1538
  assert.strictEqual(Number(offDays.lines.find((l) => l.line_type === 'Overtime').quantity), 20);
  const none = await run('OD-NONE', { overtime_enabled: false });
  assert.strictEqual(Number(none.net), 1080);
});
