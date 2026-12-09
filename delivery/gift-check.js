import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { start } from '../app.js';
import { monitor, startBrowser } from './profiling.js';
import { compile } from './compile.js';

// 赠礼代办验收：真实 Chromium + 多个互相独立的浏览器会话，
// 分别核对“先撤回”和“先验收”两条路径，以及赠礼人/受赠人各自可见信息与 15 KiB 脚本预算。
const CLOCK = '2026-12-09T04:00:00.000Z';
const LIMIT_BYTES = 15 * 1024;

const directory = await mkdtemp(join(tmpdir(), 'gift-accept-'));
const assets = join(directory, 'assets');
await compile(assets);
// 每次取钟前进 1 秒，使同一脚本内的事件时间按办理顺序可区分（日期仍固定在演示日）。
let clockMs = Date.parse(CLOCK);
const clock = () => new Date(clockMs += 1000);
const { origin, server } = await start({
  port: 0, database: join(directory, 'gift.json'), assets, clock,
});

const checks = [];
function check(name, condition, detail) {
  assert.ok(condition, name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
  checks.push({ name, ok: true });
}

async function api(path, body) {
  const response = await fetch(origin + path, body ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  } : undefined);
  let json = null;
  try { json = await response.json(); } catch { /* 非 JSON */ }
  return { status: response.status, json };
}

async function counterText(probe) {
  return probe.page.locator('#counter').innerText();
}

async function assertNoOverflow(probe, label) {
  const overflow = await probe.page.evaluate(() =>
    document.documentElement.scrollWidth > window.innerWidth + 1);
  check(label + '（390px 视口）无横向溢出', !overflow, { overflow });
}

async function createDelegation(probe, { unit, giver, recipient, note }) {
  const { page, ready } = probe;
  await page.goto(origin + '/?view=sale&id=T-210');
  await ready('sale');
  await page.getByRole('link', { name: /赠礼代办/ }).first().click();
  await ready('gift');
  await page.getByRole('combobox', { name: '单件', exact: true }).selectOption(unit);
  await page.getByRole('textbox', { name: '赠礼人称呼', exact: true }).fill(giver);
  await page.getByRole('textbox', { name: '受赠者称呼', exact: true }).fill(recipient);
  await page.getByRole('textbox', { name: '代办说明', exact: true }).fill(note);
  await page.getByRole('button', { name: '生成赠礼代办', exact: true }).click();
  await ready('gift');
  await page.waitForURL(/[?&]id=D[1-9]\d*/);
  return new URL(page.url()).searchParams.get('id');
}

async function revokeInUi(probe, note) {
  const { page } = probe;
  await page.locator('summary', { hasText: '赠礼人撤回代办' }).click();
  await page.getByRole('textbox', { name: '撤回说明', exact: true }).fill(note);
  await page.getByRole('button', { name: '确认撤回代办', exact: true }).click();
}

const probes = [];
let browser;
const report = { clock: CLOCK, limitBytes: LIMIT_BYTES, checks, scenarios: {} };

try {
  browser = await startBrowser();

  // ---- 预算探针：全新独立会话，默认入口冷开普通小票直到件位可选 ----
  const budget = await monitor(browser);
  probes.push(budget);
  await budget.page.goto(origin + '/?view=sale&id=T-210');
  await budget.ready('sale');
  const unitSelect = budget.page.getByRole('combobox', { name: '单件', exact: true });
  await unitSelect.waitFor({ state: 'visible' });
  check('件位下拉已可选', await unitSelect.isEnabled());
  const optionCount = await unitSelect.locator('option').count();
  check('T-210 四个件位都在下拉中', optionCount === 4, { optionCount });
  const budgetStats = await budget.stats();
  report.byteBudget = {
    transferBytes: budgetStats.bytes, limitBytes: LIMIT_BYTES,
    within: budgetStats.bytes <= LIMIT_BYTES, overflow: budgetStats.overflow,
    resources: budgetStats.resources.map(item => ({ name: item.name.split('/').pop(), transfer: item.bytes })),
  };
  check('默认入口冷开小票到件位可选脚本传输 ≤ 15 KiB',
    budgetStats.bytes <= LIMIT_BYTES, report.byteBudget);
  check('冷开小票页 390px 无横向溢出', budgetStats.overflow === false, { overflow: budgetStats.overflow });
  await budget.page.screenshot({ path: '/tmp/gift-work/shot-sale-budget.png', fullPage: true });
  await budget.context.close();

  // ---- 场景一：先撤回（赠礼人会话 gR × 受赠人独立会话 rR） ----
  const gR = await monitor(browser);
  const rR = await monitor(browser);
  probes.push(gR, rR);
  const dR = await createDelegation(gR, {
    unit: 'L1:1', giver: '林岚', recipient: '小禾', note: '生日礼物，带这件 73 码到店',
  });
  check('撤回场景生成代办 D1', dR === 'D1', { dR });

  await rR.page.goto(origin + '/?view=delegate&id=' + dR);
  await rR.ready('delegate');
  const rBefore = await counterText(rR);
  check('撤回前受赠人看到获准商品与件位', rBefore.includes('L1:1') && rBefore.includes('云杉连身衣'));
  check('受赠投影不含同票其他件位', !/L1:2|L1:3|L2:1/.test(rBefore));
  check('受赠投影不含其他商品与整单付款',
    !rBefore.includes('秋雀') && !rBefore.includes('QQ-80') && !rBefore.includes('309.01') && !rBefore.includes('129.00'));
  check('受赠人看到代办有效进度', rBefore.includes('代办有效') && rBefore.includes('柜台核验后受理'));
  await assertNoOverflow(rR, '受赠人代办页（撤回前）');
  await rR.page.screenshot({ path: '/tmp/gift-work/shot-recipient-revoke-active.png', fullPage: true });

  await revokeInUi(gR, '改由本人周末带小票到店');
  await gR.page.getByText('已撤回', { exact: true }).first().waitFor();
  await gR.ready('gift');
  const gRText = await counterText(gR);
  check('赠礼人会话看到撤回成功', gRText.includes('已撤回') && gRText.includes('赠礼人撤回'));
  await assertNoOverflow(gR, '赠礼人代办详情（撤回后）');
  await gR.page.screenshot({ path: '/tmp/gift-work/shot-giver-revoked.png', fullPage: true });

  await rR.page.reload();
  await rR.ready('delegate');
  const rAfter = await counterText(rR);
  check('撤回后受赠人会话看到已撤回', rAfter.includes('已撤回') && rAfter.includes('不能再凭它到店办理'));

  const viaRevoked = await api('/api/case', {
    actor: 'MEI', request: 'GR-VIA-REVOKED', delegation: dR,
    reason: 'wash', remedy: 'refund', note: '柜台试图凭撤回代办受理',
  });
  check('柜台不能凭已撤回代办受理（409 delegation-inactive）',
    viaRevoked.status === 409 && viaRevoked.json.code === 'delegation-inactive', viaRevoked.json);
  const queueAfterRevoke = await api('/api/queue');
  check('撤回路径没有产生任何售后受理', queueAfterRevoke.json.visible.length === 0,
    queueAfterRevoke.json.visible.map(row => row.id));
  report.scenarios.revokeFirst = { delegation: dR, recipientSaw: ['获准 L1:1 云杉连身衣', '代办有效', '撤回后已撤回'] };

  // ---- 场景二：先验收（赠礼人 gV × 受赠人 rV × 柜台 desk 三个独立会话） ----
  const gV = await monitor(browser);
  const rV = await monitor(browser);
  const desk = await monitor(browser);
  probes.push(gV, rV, desk);
  const dV = await createDelegation(gV, {
    unit: 'L1:2', giver: '苏晴', recipient: '阿豆', note: '孩子的米白 73 码新衣',
  });
  check('验收场景生成代办 D2', dV === 'D2', { dV });

  await rV.page.goto(origin + '/?view=delegate&id=' + dV);
  await rV.ready('delegate');
  const vBefore = await counterText(rV);
  check('验收前受赠人看到获准件 L1:2', vBefore.includes('L1:2') && vBefore.includes('云杉连身衣'));
  check('验收前受赠投影不含其他件位与整单付款',
    !/L1:1|L1:3|L2:1/.test(vBefore) && !vBefore.includes('秋雀') && !vBefore.includes('309.01'));

  // 柜台会话核验代办并单件受理
  await desk.page.goto(origin + '/?view=gift&id=' + dV);
  await desk.ready('gift');
  const deskBefore = await counterText(desk);
  check('柜台会话可核到代办、件位与冻结实付',
    deskBefore.includes(dV) && deskBefore.includes('L1:2') && deskBefore.includes('¥60.00') && deskBefore.includes('阿豆'));
  await desk.page.getByRole('combobox', { name: '售后原因', exact: true }).selectOption('wash');
  await desk.page.getByRole('combobox', { name: '办理方式', exact: true }).selectOption('refund');
  await desk.page.getByRole('textbox', { name: '受理说明', exact: true }).fill('代办人携件到店，核验件位与规格一致');
  await desk.page.getByRole('button', { name: '凭代办受理售后', exact: true }).click();
  await desk.ready('case');
  await desk.page.waitForURL(/[?&]id=A[1-9]\d*/);
  const caseId = new URL(desk.page.url()).searchParams.get('id');
  check('凭代办只生成一份售后受理 A1', caseId === 'A1', { caseId });
  const caseText0 = await counterText(desk);
  check('售后单挂接代办 D2 与受赠人', caseText0.includes(dV) && caseText0.includes('阿豆'));
  await assertNoOverflow(desk, '柜台售后单（代办受理）');
  await desk.page.screenshot({ path: '/tmp/gift-work/shot-counter-case-delegation.png', fullPage: true });

  // 柜台实物验收
  await desk.page.getByRole('textbox', { name: '保管签', exact: true }).fill('TAG-G2');
  await desk.page.getByRole('textbox', { name: '验收说明', exact: true }).fill('实物与获准 L1:2 一致');
  await desk.page.getByRole('button', { name: '登记验收', exact: true }).click();
  await desk.page.getByText('已验待结', { exact: true }).first().waitFor();
  await desk.ready('case');

  // 赠礼人在验收后尝试撤回：刷新拿到新版本，UI 必须给出拒绝原因
  await gV.page.goto(origin + '/?view=gift&id=' + dV);
  await gV.ready('gift');
  await revokeInUi(gV, '验收后才想撤回');
  await gV.page.getByText(/实物已经柜台验收登记/).waitFor({ timeout: 15000 });
  const gVRevokeText = await counterText(gV);
  check('赠礼人看到验收后不可撤回的明确原因', gVRevokeText.includes('代办不能撤回') && gVRevokeText.includes('保管与办理'));

  const dNow = (await api('/api/delegation/' + dV)).json;
  const revokeAfter = await api('/api/delegation/' + dV + '/revoke', {
    actor: 'GIVER', request: 'GV-REV-AFTER', expected: dNow.version, note: '接口再试撤回',
  });
  check('接口同样拒绝验收后撤回（409 delegation-received）',
    revokeAfter.status === 409 && revokeAfter.json.code === 'delegation-received', revokeAfter.json);

  // 安全不变量：衣服没丢、件位没被重新占用
  const dAfter = (await api('/api/delegation/' + dV)).json;
  check('代办仍为 bound 且仍关联 A1', dAfter.status === 'bound' && dAfter.claim.id === caseId,
    { status: dAfter.status, claim: dAfter.claim?.id });
  const receipt = (await api('/api/sale/T-210')).json;
  const unitV = receipt.units.find(unit => unit.id === 'L1:2');
  check('原票件位 L1:2 仍只指向 A1 且不可再办', unitV.claim === caseId && unitV.eligible === false, unitV);
  const stock = (await api('/api/stock')).json;
  const tagItem = stock.items.find(item => item.tag === 'TAG-G2');
  check('已收衣服 TAG-G2 仍在柜台保管且归属 A1',
    tagItem && tagItem.state === 'at-counter' && tagItem.claim === caseId, tagItem);
  const directSameUnit = await api('/api/case', {
    actor: 'MEI', request: 'GV-DIRECT-SAME', sale: 'T-210', unit: 'L1:2',
    reason: 'wash', remedy: 'refund', note: '本人随后也来办同一件',
  });
  check('本人与代办人先后办同一件只保留一份受理（unit-claimed）',
    directSameUnit.status === 409 && directSameUnit.json.code === 'unit-claimed', directSameUnit.json);

  // 柜台结算：退款仍按原单件实付 6000 分归属原票
  await desk.page.getByRole('textbox', { name: '结算号', exact: true }).fill('PAY-G2');
  await desk.page.getByRole('textbox', { name: '结算说明', exact: true }).fill('按 L1:2 单件实付 6000 分退回原付款');
  await desk.page.getByRole('button', { name: '确认结算', exact: true }).click();
  await desk.page.getByRole('link', { name: 'PAY-G2', exact: true }).waitFor();
  await desk.ready('case');

  // 受赠人会话刷新：看到验收进度与交件后结果
  await rV.page.reload();
  await rV.ready('delegate');
  const vAfter = await counterText(rV);
  check('受赠人看到办理完成与退款结果',
    vAfter.includes('该件售后已办理完成') && vAfter.includes('退款') && vAfter.includes('¥60.00') && vAfter.includes('PAY-G2'));
  check('受赠人时间线含验收与结算环节', vAfter.includes('实物一致验收') && vAfter.includes('完成结算'));
  check('受赠结果仍只围绕获准单件', !/L1:1|L1:3|L2:1/.test(vAfter) && !vAfter.includes('309.01'));
  await assertNoOverflow(rV, '受赠人结果页（验收后）');
  await rV.page.screenshot({ path: '/tmp/gift-work/shot-recipient-result.png', fullPage: true });

  // 赠礼人会话从原票继续查完整结算
  await gV.page.goto(origin + '/?view=sale&id=T-210');
  await gV.ready('sale');
  const gSale = await counterText(gV);
  check('赠礼人在原票看到完整结算基数（整单 ¥309.01 与其他商品 ¥129.00）',
    gSale.includes('¥309.01') && gSale.includes('¥129.00') && gSale.includes('L2:1'));
  await gV.page.getByRole('link', { name: caseId, exact: true }).first().click();
  await gV.ready('case');
  await gV.page.getByRole('link', { name: 'PAY-G2', exact: true }).click();
  await gV.ready('payments');
  const gPayment = await counterText(gV);
  check('赠礼人从原票追到正式凭证：T-210 / L1:2 / 退款 ¥60.00',
    gPayment.includes('PAY-G2') && gPayment.includes('T-210') && gPayment.includes('L1:2')
      && gPayment.includes('退款') && gPayment.includes('¥60.00'));
  await assertNoOverflow(gV, '赠礼人结算凭证页');
  await gV.page.screenshot({ path: '/tmp/gift-work/shot-giver-payment.png', fullPage: true });

  // 实物后续交接：退款验收后入隔离柜（不影响可售库存）
  const move = await api('/api/custody/TAG-G2', {
    actor: 'XI', request: 'GV-MOVE-G2', state: 'quarantined', note: '退款完成，移入隔离柜',
  });
  check('已收衣服完成隔离交接', move.status === 200 && move.json.item.state === 'quarantined', move.json);
  report.scenarios.verifyFirst = {
    delegation: dV, case: caseId, tag: 'TAG-G2', payment: 'PAY-G2', refundCents: 6000,
    recipientSaw: ['获准 L1:2', '受理/验收进度', '退款 ¥60.00 / PAY-G2'],
    giverSaw: ['原票完整 ¥309.01', '其他商品 L2:1 ¥129.00', '凭证 PAY-G2 归属 T-210/L1:2'],
  };

  // ---- 同件位“本人先 / 代办后”的顺序补充（API 独立核对） ----
  const ownL11 = await api('/api/case', {
    actor: 'MEI', request: 'GR-OWN-L11', sale: 'T-210', unit: 'L1:1',
    reason: 'wash', remedy: 'refund', note: '撤回后本人直接办理 L1:1',
  });
  check('撤回释放件位后本人可直接受理 L1:1', ownL11.status === 200, ownL11.json);
  const d3 = await api('/api/delegation', {
    actor: 'GIVER', request: 'D3-CREATE', sale: 'T-210', unit: 'L1:3',
    giver: '周祁', recipient: '阿柚', note: '本人先办对照',
  });
  check('第三份代办 D3 建立', d3.status === 200 && d3.json.delegation.id === 'D3', d3.json);
  const ownL13 = await api('/api/case', {
    actor: 'MEI', request: 'A3-OWN-L13', sale: 'T-210', unit: 'L1:3',
    reason: 'attachment', remedy: 'refund', note: '本人先到店直接受理',
  });
  check('本人先受理 L1:3 成功', ownL13.status === 200, ownL13.json);
  const a3Id = ownL13.json.claim.id;
  const d3After = (await api('/api/delegation/D3')).json;
  check('本人先受理后 D3 自动 superseded 并挂同一受理',
    d3After.status === 'superseded' && d3After.claim.id === a3Id, { status: d3After.status, claim: d3After.claim?.id });
  const viaD3 = await api('/api/case', {
    actor: 'MEI', request: 'A3-VIA-D3', delegation: 'D3',
    reason: 'wash', remedy: 'refund', note: '代办人后到',
  });
  check('代办人后到不能再凭失效 D3 受理',
    viaD3.status === 409 && viaD3.json.code === 'delegation-inactive', viaD3.json);
  const dupOwnL13 = await api('/api/case', {
    actor: 'MEI', request: 'A3-DUP', sale: 'T-210', unit: 'L1:3',
    reason: 'wash', remedy: 'refund', note: '重复本人',
  });
  check('同一件位始终只有一份有效受理',
    dupOwnL13.status === 409 && dupOwnL13.json.code === 'unit-claimed', dupOwnL13.json);
  const queueFinal = await api('/api/queue');
  const unitClaims = queueFinal.json.visible.map(row => row.unit).sort();
  check('队列中每件位至多一份受理（L1:1/A2、L1:2/A1、L1:3/A3）',
    queueFinal.json.visible.length === 3 && JSON.stringify(unitClaims) === JSON.stringify(['L1:1', 'L1:2', 'L1:3']),
    queueFinal.json.visible.map(row => [row.id, row.unit, row.status]));

  // 柜台默认总览的赠礼代办面板可核全部代办
  await desk.page.goto(origin + '/');
  await desk.ready('queue');
  const queueText = await counterText(desk);
  check('柜台总览列出赠礼代办面板与 D1/D2/D3',
    queueText.includes('赠礼代办 · 单件授权') && ['D1', 'D2', 'D3'].every(id => queueText.includes(id)));
  await assertNoOverflow(desk, '柜台总览（含代办面板）');
  await desk.page.screenshot({ path: '/tmp/gift-work/shot-counter-queue.png', fullPage: true });

  // 各会话不得有页面脚本错误
  for (const probe of probes) {
    check('Chromium 会话无 pageerror', probe.errors.length === 0, probe.errors);
    await probe.context.close().catch(() => {});
  }
  report.ok = true;
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.ok = false;
  report.error = error.message;
  console.error(JSON.stringify(report, null, 2));
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  for (const probe of probes) await probe.context?.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  await new Promise(done => server.close(done));
  await rm(directory, { recursive: true, force: true });
}
