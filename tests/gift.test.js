import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setup, epoch, receive, settle } from './helpers.js';
import { start } from '../app.js';
import { compile } from '../delivery/compile.js';

const giver = { actor: 'GIVER', request: 'D-OPEN-1', sale: 'T-210', unit: 'L1:1',
  giver: '林岚', recipient: '小禾', note: '生日礼物，带一件就好' };

function create(desk, request, overrides = {}) {
  return desk.delegationEntry({ ...giver, request, ...overrides }).delegation;
}

test('代办冻结原票单件身份与实付，受赠投影只含获准件', t => {
  const { desk } = setup(t);
  const d = create(desk, 'D-OPEN-1');
  assert.equal(d.id, 'D1');
  assert.equal(d.sale, 'T-210');
  assert.equal(d.unit, 'L1:1');
  assert.equal(d.variant, 'YS-73');
  assert.equal(d.paid, 6001);
  assert.equal(d.status, 'active');
  assert.equal(d.version, 1);
  const view = desk.delegate('D1');
  assert.equal(view.item.unit, 'L1:1');
  assert.equal(view.item.paid, 6001);
  assert.match(view.item.title, /米白 73/);
  const json = JSON.stringify(view);
  assert.ok(!json.includes('L2:1'), '受赠投影不得出现同票另一件位');
  assert.ok(!json.includes('QQ-80'), '受赠投影不得出现同票其他商品');
  assert.ok(!json.includes('12900') && !json.includes('30901'), '受赠投影不得带整单付款');
  const receipt = desk.sale('T-210');
  assert.equal(receipt.total, 30901);
  assert.equal(receipt.delegations.length, 1);
  assert.equal(receipt.delegations[0].id, 'D1');
  assert.equal(receipt.units.length, 4);
  const queue = desk.receipts();
  assert.equal(queue.delegations.length, 1);
  assert.equal(queue.delegations[0].recipient, '小禾');
});

test('先撤回：撤回后受赠方见已撤回，柜台不能凭代办受理，件位可由本人办理', t => {
  const { desk } = setup(t);
  create(desk, 'D-OPEN-1');
  const revoked = desk.revokeDelegation('D1', { actor: 'GIVER', request: 'D-REV-1', expected: 1, note: '改本人到店' }).delegation;
  assert.equal(revoked.status, 'revoked');
  assert.equal(revoked.version, 2);
  assert.equal(desk.delegate('D1').progress.key, 'revoked');
  assert.throws(() => desk.claimEntry({ actor: 'MEI', request: 'C-VIA-D', delegation: 'D1',
    reason: 'wash', remedy: 'refund', note: '凭撤回代办' }), { code: 'delegation-inactive' });
  assert.equal(desk.receipts().visible.length, 0, '撤回不得产生售后受理');
  const own = desk.claimEntry({ actor: 'MEI', request: 'C-OWN-1', sale: 'T-210', unit: 'L1:1',
    reason: 'wash', remedy: 'refund', note: '本人带小票办理' }).claim;
  assert.equal(own.id, 'A1');
  assert.equal(own.delegation, undefined);
  assert.equal(desk.sale('T-210').units.find(unit => unit.id === 'L1:1').claim, 'A1');
});

test('先验收：凭代办受理后撤回被拒，衣服与件位唯一性保持，退款按原单件归属', t => {
  const { desk } = setup(t);
  create(desk, 'D-OPEN-2', { unit: 'L1:2', giver: '苏晴', recipient: '阿豆' });
  const opened = desk.claimEntry({ actor: 'MEI', request: 'C-D1', delegation: 'D1',
    reason: 'wash', remedy: 'refund', note: '受赠人到店交件' }).claim;
  assert.equal(opened.id, 'A1');
  assert.equal(opened.delegation, 'D1');
  assert.equal(opened.delegate.recipient, '阿豆');
  assert.equal(desk.delegation('D1').status, 'bound');
  assert.throws(() => create(desk, 'D-OPEN-DUP', { unit: 'L1:2' }), { code: 'unit-claimed' });
  assert.throws(() => desk.claimEntry({ actor: 'MEI', request: 'C-DIRECT', sale: 'T-210', unit: 'L1:2',
    reason: 'wash', remedy: 'refund', note: '本人也来办' }), { code: 'unit-claimed' });
  const ready = receive(desk, opened, 'TAG-G2');
  assert.equal(ready.status, 'received');
  assert.throws(() => desk.revokeDelegation('D1', { actor: 'GIVER', request: 'D-REV-AFTER', expected: 2, note: '想撤回' }),
    { code: 'delegation-received', status: 409 });
  const still = desk.delegation('D1');
  assert.equal(still.status, 'bound');
  assert.equal(still.version, 2, '被拒撤回不得推进版本');
  assert.equal(desk.case('A1').custodyItem.tag, 'TAG-G2');
  assert.equal(desk.stock('at-counter').items.find(item => item.tag === 'TAG-G2').state, 'at-counter');
  const paid = settle(desk, ready, 'PAY-G2');
  assert.equal(paid.settlement.value, 6000, 'L1:2 分摊实付 6000 分');
  assert.equal(paid.settlement.sale, 'T-210');
  assert.equal(paid.settlement.unit, 'L1:2');
  const voucher = desk.lookupPayment('PAY-G2');
  assert.equal(voucher.paid, 6000);
  assert.equal(voucher.claim, 'A1');
  const recipient = desk.delegate('D1');
  assert.equal(recipient.progress.key, 'completed');
  assert.deepEqual(recipient.result, {
    kind: 'refund', kindText: '退款', value: 6000, paid: 6000, reference: 'PAY-G2',
    at: epoch, replacementTitle: null, sale: 'T-210', unit: 'L1:2',
  });
  const receipt = desk.sale('T-210');
  assert.equal(receipt.total, 30901, '原票完整结算视图不被代办裁剪');
  assert.equal(receipt.history.length, 1);
  assert.deepEqual(desk.payments('T-210').map(row => row.reference), ['PAY-G2']);
});

test('验收前已受理的代办撤回会连带取消受理并释放换货预留', t => {
  const { desk } = setup(t);
  create(desk, 'D-EX', { unit: 'L1:1' });
  const opened = desk.claimEntry({ actor: 'MEI', request: 'C-EX', delegation: 'D1',
    reason: 'wash', remedy: 'exchange', replacement: 'YS-80', note: '代办换货' }).claim;
  assert.equal(desk.shelf('YS-80').held, 1);
  assert.equal(desk.shelf('YS-80').available, 0);
  const revoked = desk.revokeDelegation('D1', { actor: 'GIVER', request: 'D-EX-REV', expected: 2,
    note: '撤回并取消' }).delegation;
  assert.equal(revoked.status, 'revoked');
  assert.equal(desk.case(opened.id).status, 'cancelled');
  assert.equal(desk.shelf('YS-80').held, 0);
  assert.equal(desk.shelf('YS-80').available, 1);
  assert.equal(desk.sale('T-210').units.find(unit => unit.id === 'L1:1').eligible, true);
  assert.equal(desk.delegate('D1').progress.key, 'revoked');
  const again = desk.claimEntry({ actor: 'MEI', request: 'C-EX-AGAIN', sale: 'T-210', unit: 'L1:1',
    reason: 'wash', remedy: 'refund', note: '撤回后重新受理' }).claim;
  assert.equal(again.id, 'A2');
});

test('本人先直接受理时有效代办自动失效，代办通道不能产生第二份受理', t => {
  const { desk } = setup(t);
  create(desk, 'D-PRINCIPAL', { unit: 'L1:3' });
  const own = desk.claimEntry({ actor: 'MEI', request: 'C-OWN-3', sale: 'T-210', unit: 'L1:3',
    reason: 'attachment', remedy: 'refund', note: '本人先到店' }).claim;
  assert.equal(own.id, 'A1');
  assert.equal(own.delegation, 'D1');
  const d = desk.delegation('D1');
  assert.equal(d.status, 'superseded');
  assert.equal(d.claim.id, 'A1');
  assert.throws(() => desk.claimEntry({ actor: 'MEI', request: 'C-VIA-D1', delegation: 'D1',
    reason: 'wash', remedy: 'refund', note: '代办人后到' }), { code: 'delegation-inactive' });
  assert.throws(() => desk.revokeDelegation('D1', { actor: 'GIVER', request: 'D-REV-LATE', expected: 2, note: '撤回' }),
    { code: 'delegation-inactive' });
  assert.throws(() => desk.claimEntry({ actor: 'MEI', request: 'C-DUP-OWN', sale: 'T-210', unit: 'L1:3',
    reason: 'wash', remedy: 'refund', note: '重复' }), { code: 'unit-claimed' });
  assert.equal(desk.receipts().visible.length, 1);
});

test('代办与撤回请求按规范化流水幂等，重复请求返回原回执', t => {
  const { desk } = setup(t);
  const first = desk.delegationEntry({ ...giver, request: 'D-IDEM' });
  assert.equal(first.replay, false);
  const againCreate = desk.delegationEntry({ ...giver, request: 'D-IDEM' });
  assert.equal(againCreate.replay, true);
  assert.equal(againCreate.delegation.id, 'D1');
  const fields = { actor: 'GIVER', request: 'D-REV-IDEM', expected: 1, note: '撤回' };
  const firstRev = desk.revokeDelegation('D1', fields);
  assert.equal(firstRev.replay, false);
  const secondRev = desk.revokeDelegation('D1', { ...fields, note: '撤回' });
  assert.equal(secondRev.replay, true);
  assert.equal(secondRev.delegation.version, 2);
  assert.throws(() => desk.revokeDelegation('D1', { ...fields, note: '换一条说明' }),
    { code: 'different-request' });
});

test('代办编号、称呼、件位与版本输入被严格校验', t => {
  const { desk } = setup(t);
  assert.throws(() => desk.delegation('D9'), { code: 'missing-delegation' });
  assert.throws(() => create(desk, 'D-BAD-UNIT', { unit: 'L9:9' }), { code: 'missing-unit' });
  assert.throws(() => create(desk, 'D-BAD-GIVER', { giver: ' ' }), { code: 'invalid-text' });
  assert.throws(() => create(desk, 'D-BAD-RECIPIENT', { recipient: '' }), { code: 'invalid-text' });
  create(desk, 'D-OK');
  assert.throws(() => desk.revokeDelegation('D1', { actor: 'GIVER', request: 'D-REV-STALE', expected: 9, note: 'x' }),
    { code: 'delegation-changed' });
  assert.throws(() => desk.revokeDelegation('D1', { actor: 'GIVER', request: 'D-REV-NOEXP', note: 'x' }),
    { code: 'invalid-number' });
});

async function httpBackend(t) {
  const root = await mkdtemp(join(tmpdir(), 'gift-http-'));
  const assets = join(root, 'dist');
  const manifest = await compile(assets);
  const clerk = await start({ port: 0, database: join(root, 'desk.json'), assets, clock: () => new Date(epoch) });
  t.after(async () => {
    await new Promise(done => clerk.server.close(done));
    await rm(root, { recursive: true, force: true });
  });
  const post = (path, body) => fetch(clerk.origin + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const get = path => fetch(clerk.origin + path);
  return { post, get, manifest, assets, origin: clerk.origin };
}

test('赠礼代办 HTTP 路由、受理、撤回与受赠投影一致', async t => {
  const { post, get } = await httpBackend(t);
  const created = await post('/api/delegation', { actor: 'GIVER', request: 'HTTP-D1', sale: 'T-210',
    unit: 'L1:1', giver: '林岚', recipient: '小禾', note: '接口核对' });
  assert.equal(created.status, 200);
  const { delegation } = await created.json();
  assert.equal(delegation.id, 'D1');
  const list = await (await get('/api/delegation')).json();
  assert.ok(Array.isArray(list) && list.length === 1 && list[0].id === 'D1');
  const recipient = await (await get('/api/delegate/D1')).json();
  assert.equal(recipient.item.unit, 'L1:1');
  const viaAudience = await (await get('/api/delegation/D1?audience=recipient')).json();
  assert.equal(viaAudience.item.paid, 6001);
  const accepted = await post('/api/case', { actor: 'MEI', request: 'HTTP-C1', delegation: 'D1',
    reason: 'wash', remedy: 'refund', note: '柜台凭码受理' });
  assert.equal(accepted.status, 200);
  const { claim } = await accepted.json();
  assert.equal(claim.id, 'A1');
  assert.equal(claim.delegation, 'D1');
  const receive = await post('/api/case/A1/receive', { actor: 'MEI', request: 'HTTP-R1',
    expected: claim.version, tag: 'TAG-H1', result: 'verified', note: '一致' });
  assert.equal(receive.status, 200);
  const after = await receive.json();
  assert.equal(after.claim.status, 'received');
  const dNow = await (await get('/api/delegation/D1')).json();
  const blocked = await post('/api/delegation/D1/revoke', { actor: 'GIVER', request: 'HTTP-RV1',
    expected: dNow.version, note: '验收后撤回' });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).code, 'delegation-received');
  const missing = await get('/api/delegation/D9');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'missing-delegation');
});

test('默认入口冷开到件位可选的脚本体积守住 15 KiB 预算', async t => {
  const { manifest, assets } = await httpBackend(t);
  const { readFile } = await import('node:fs/promises');
  const entry = manifest.chunks.find(item => item.name === manifest.entries.default);
  const saleChunk = manifest.chunks.find(item => item.sources.includes('counter/sale.js'));
  const entryBytes = await readFile(join(assets, entry.name));
  const saleBytes = await readFile(join(assets, saleChunk.name));
  const raw = entryBytes.length + saleBytes.length;
  // 两个脚本响应各自带响应头，Chromium transferSize 约为正文加数百字节头。
  assert.ok(raw + 900 <= 15 * 1024, '默认入口 + 小票块原始 ' + raw + ' 字节，加响应头后须 ≤ 15360');
});
