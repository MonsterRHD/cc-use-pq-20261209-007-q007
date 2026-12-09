import { CounterError, code, integer, requireFact, words } from '../ledger/input.js';
import { purchaseOf, saleUnits, variantOf, remainingClaim, eligibleUnits } from '../ledger/sales.js';
import { claimView, cancelClaim } from './cases.js';
import { explainEligibility } from './eligibility.js';

export const delegationStatuses = ['active', 'bound', 'revoked', 'superseded'];

export const delegationNames = Object.freeze({
  active: '代办有效',
  bound: '已凭代办受理',
  revoked: '已撤回',
  superseded: '本人已直接受理',
});

export const delegationEventNames = Object.freeze({
  created: '代办成立',
  bound: '柜台凭代办受理',
  revoked: '赠礼人撤回',
  superseded: '本人直接受理',
});

const claimEventNames = Object.freeze({
  opened: '受理成立',
  verified: '实物一致验收',
  mismatch: '实物不符',
  settled: '完成结算',
  cancelled: '售后取消',
});

export function delegationOf(data, id) {
  code(id, '代办');
  const delegation = data.delegations[id];
  requireFact(delegation, 'missing-delegation', '没有该赠礼代办', 404);
  return delegation;
}

function record(delegation, type, actor, note, at) {
  delegation.events.push({ type, actor, note, at });
  delegation.version++;
}

function optionalNote(input, label, max = 180) {
  return typeof input.note === 'string' && input.note.trim()
    ? words(input.note, label, max) : '';
}

function checkVersion(delegation, input) {
  const expected = integer(input.expected, '所见代办版本', 1);
  requireFact(expected === delegation.version, 'delegation-changed', '代办已变更，请重新查看',
    409, { version: delegation.version });
}

export function activeDelegationForUnit(data, sale, unit) {
  return Object.values(data.delegations)
    .find(item => item.sale === sale && item.unit === unit && item.status === 'active') ?? null;
}

export function openDelegation(data, input, now) {
  const receipt = purchaseOf(data, input.sale);
  const unit = saleUnits(receipt).find(row => row.id === input.unit);
  requireFact(unit, 'missing-unit', '此件商品不在小票上', 404);
  requireFact(!remainingClaim(data, receipt.id, unit.id),
    'unit-claimed', '此件已经在办或完成售后，不能再建立赠礼代办', 409);
  requireFact(!activeDelegationForUnit(data, receipt.id, unit.id),
    'delegation-exists', '该件已有一份有效赠礼代办', 409);
  const giver = words(input.giver, '赠礼人称呼', 24);
  const recipient = words(input.recipient, '受赠者称呼', 24);
  const note = optionalNote(input, '代办说明');
  const id = 'D' + data.delegationSeq++;
  const delegation = {
    id, sale: receipt.id, store: receipt.store, unit: unit.id, variant: unit.variant,
    paid: unit.paid, giver, recipient, note, status: 'active', claim: null,
    events: [], version: 0,
  };
  record(delegation, 'created', input.actor,
    note || ('赠礼人 ' + giver + ' 为受赠人 ' + recipient + ' 建立单件代办'), now);
  data.delegations[id] = delegation;
  return delegation;
}

// 柜台凭代办开售后单前，把请求的小票与件位锁定为代办所载单件。
export function prepareDelegationClaim(data, body) {
  const key = body.delegation ?? body.delegationId;
  if (!key) return body;
  const delegation = delegationOf(data, key);
  requireFact(delegation.status === 'active', 'delegation-inactive',
    delegation.status === 'revoked' ? '该代办已由赠礼人撤回，不能据此受理'
      : delegation.status === 'superseded' ? '该件已由小票本人直接受理，代办已经失效'
        : '该代办已用于受理，同一件位只保留一份有效受理',
    409, { status: delegation.status, claim: delegation.claim });
  return { ...body, delegation: delegation.id, sale: delegation.sale, unit: delegation.unit };
}

// 受理成立后把代办与售后单互相挂钩；若本人先直接受理，则把待办代办标记为替代失效。
export function attachDelegationClaim(data, body, claim, now) {
  const key = body.delegation ?? body.delegationId;
  if (key) {
    const delegation = delegationOf(data, key);
    requireFact(delegation.status === 'active', 'delegation-inactive', '代办状态已变化，请重新核对',
      409, { status: delegation.status });
    delegation.status = 'bound';
    delegation.claim = claim.id;
    claim.delegation = delegation.id;
    claim.delegate = { giver: delegation.giver, recipient: delegation.recipient };
    record(delegation, 'bound', body.actor,
      '柜台核验代办 ' + delegation.id + ' 并受理售后 ' + claim.id, now);
    return delegation;
  }
  const pending = activeDelegationForUnit(data, claim.sale, claim.unit);
  if (pending) {
    pending.status = 'superseded';
    pending.claim = claim.id;
    claim.delegation = pending.id;
    record(pending, 'superseded', body.actor,
      '小票本人已直接受理售后 ' + claim.id + '，代办 ' + pending.id + ' 自动失效', now);
    return pending;
  }
  return null;
}

// 赠礼人撤回：实物验收（已生成保管签）后一律拒绝，保证已收衣服不遗失、件位不被重新占用。
export function revokeDelegationRecord(data, delegation, input, now) {
  checkVersion(delegation, input);
  requireFact(delegation.status !== 'superseded', 'delegation-inactive',
    '该代办已因本人直接受理而失效，无需撤回', 409, { status: delegation.status });
  requireFact(delegation.status !== 'revoked', 'delegation-revoked', '该代办已经撤回',
    409, { status: delegation.status });
  const note = optionalNote(input, '撤回说明') || '赠礼人撤回代办';
  if (delegation.status === 'bound') {
    const claim = data.claims[delegation.claim];
    requireFact(claim, 'missing-claim', '代办关联的售后单不存在', 500);
    if (claim.custody || ['received', 'completed', 'rejected'].includes(claim.status)) {
      throw new CounterError('delegation-received',
        '实物已经柜台验收登记，代办不能撤回；已收衣服仍由柜台按售后流程保管与办理',
        409, { claim: claim.id, status: claim.status, tag: claim.custody });
    }
    if (claim.status === 'review') {
      cancelClaim(claim, {
        expected: claim.version, actor: input.actor,
        note: '赠礼人撤回代办 ' + delegation.id + '：' + note,
      }, now);
    }
  }
  delegation.status = 'revoked';
  record(delegation, 'revoked', input.actor, note, now);
  return delegation;
}

export function delegationView(data, delegation, now) {
  const receipt = purchaseOf(data, delegation.sale);
  const claim = delegation.claim ? claimView(data, data.claims[delegation.claim], now) : null;
  return {
    ...delegation,
    statusText: delegationNames[delegation.status],
    title: variantOf(data, delegation.variant).title,
    eligibility: explainEligibility(receipt, eligibleUnits(data, delegation.sale), now),
    claim,
  };
}

function progressOf(delegation, claim) {
  if (delegation.status === 'revoked') {
    return { key: 'revoked', label: '代办已撤回，不能再凭它到店办理' };
  }
  if (delegation.status === 'superseded') {
    return { key: 'superseded', label: '小票本人已就该件直接受理，本代办失效' };
  }
  if (!claim) return { key: 'waiting', label: '代办有效：请携带这件衣服到店，由柜台核验后受理' };
  switch (claim.status) {
    case 'review': return { key: 'accepted', label: '柜台已受理 ' + claim.id + '，等待实物验收' };
    case 'received': return { key: 'verified', label: '实物已验收一致，等待结算与交件结果' };
    case 'rejected': return { key: 'mismatch', label: '验收结论为实物不符，柜台将按约定归还原物' };
    case 'cancelled': return { key: 'cancelled', label: '关联售后已取消' };
    case 'completed': return { key: 'completed', label: '该件售后已办理完成' };
    default: return { key: claim.status, label: claim.status };
  }
}

// 受赠人独立会话可见的最小投影：只有获准单件与进度，不含同票其他商品和整单付款。
export function delegateView(data, id, now) {
  const delegation = delegationOf(data, id);
  const receipt = purchaseOf(data, delegation.sale);
  const claim = delegation.claim ? data.claims[delegation.claim] : null;
  const timeline = [
    ...delegation.events.map(event => ({
      at: event.at, actor: event.actor, note: event.note,
      stage: delegationEventNames[event.type] ?? event.type,
    })),
    ...(claim ? claim.events.map(event => ({
      at: event.at, actor: event.actor, note: event.note,
      stage: claimEventNames[event.type] ?? event.type,
    })) : []),
  ].sort((a, b) => a.at.localeCompare(b.at));
  let result = null;
  if (claim?.status === 'completed') {
    const settlement = claim.settlement;
    result = {
      kind: settlement.kind,
      kindText: settlement.kind === 'refund' ? '退款' : '换货',
      value: settlement.value, paid: settlement.paid, reference: settlement.reference, at: settlement.at,
      replacementTitle: settlement.replacement ? variantOf(data, settlement.replacement).title : null,
      sale: settlement.sale, unit: settlement.unit,
    };
  }
  return {
    id: delegation.id,
    sale: delegation.sale,
    status: delegation.status,
    statusText: delegationNames[delegation.status],
    store: delegation.store,
    sold: receipt.sold,
    giver: delegation.giver,
    recipient: delegation.recipient,
    item: {
      unit: delegation.unit, variant: delegation.variant,
      title: variantOf(data, delegation.variant).title, paid: delegation.paid,
    },
    progress: progressOf(delegation, claim),
    result,
    timeline,
  };
}
