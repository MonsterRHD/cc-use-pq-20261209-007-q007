import { n, get, money, panel, pairs, state, table, select, field, textarea, input, box, commit } from './dom.js';
import { open } from './gateway.js';

const eventNames = {
  created: '代办成立', bound: '柜台凭代办受理', revoked: '赠礼人撤回', superseded: '本人直接受理',
};

function heading(context, title, ...links) {
  return n('div', { class: 'heading' }, n('h2', {}, title), n('div', { class: 'heading-links' }, links));
}

function revokeForm(context, delegation) {
  const note = textarea('撤回说明');
  const output = box();
  return n('details', { class: 'panel' },
    n('summary', {}, '赠礼人撤回代办（实物验收前可撤回）'),
    n('p', { class: 'hint' }, '实物已经柜台验收后，撤回不会作废已收衣服，也不能把同一件位重新占用；柜台将按售后流程继续办理。'),
    field('撤回说明', note),
    commit('确认撤回代办', output, () => ['/api/delegation/' + encodeURIComponent(delegation.id) + '/revoke', {
      actor: 'GIVER', expected: delegation.version, note: note.value,
    }], () => context.live() && context.refresh()),
    output);
}

function acceptForm(context, delegation, receipt) {
  const reasons = delegation.eligibility?.reasons ?? [];
  const reason = select('售后原因', reasons.map(item =>
    [item.reason, item.title + '（截止 ' + item.end.slice(0, 10) + '）', item.phase !== 'open']));
  const remedy = select('办理方式', [['refund', '退款 · 按该件原实付归属'], ['exchange', '换货 · 同款规格']]);
  const alternatives = receipt.variants[delegation.variant] ?? [];
  const replacement = select('换货规格', alternatives.map(row =>
    [row.id, row.title + ' · 可用 ' + row.available, row.available === 0]));
  const note = textarea('受理说明');
  const output = box();
  const replacementField = field('换货规格', replacement);
  const update = () => { replacementField.hidden = remedy.value !== 'exchange'; };
  remedy.addEventListener('change', update);
  update();
  return panel('柜台核验并单件受理',
    n('p', {}, '请核对受赠人交来的实物与代办所载件位、规格一致；受理只针对这一件，同票其他商品不受影响。'),
    field('售后原因', reason), field('办理方式', remedy), replacementField, field('受理说明', note),
    commit('凭代办受理售后', output, () => ['/api/case', {
      actor: 'MEI', delegation: delegation.id, reason: reason.value, remedy: remedy.value,
      replacement: remedy.value === 'exchange' ? replacement.value : null, note: note.value,
    }], item => context.live() && context.show('case', item.claim.id)),
    output);
}

function detail(context, id) {
  return (async () => {
    const delegation = await get('/api/delegation/' + encodeURIComponent(id));
    if (!context.live()) return;
    const receipt = await get('/api/sale/' + encodeURIComponent(delegation.sale));
    if (!context.live()) return;
    const values = [
      ['代办状态', state(delegation.status)],
      ['获准件位', delegation.unit],
      ['获准商品', delegation.title],
      ['该件实际实付', money(delegation.paid)],
      ['购买门店', delegation.store],
      ['购买日', delegation.sold],
      ['赠礼人', delegation.giver],
      ['受赠者', delegation.recipient],
      ['代办说明', delegation.note || '—'],
    ];
    if (delegation.claim) {
      values.push(['关联售后', n('span', {},
        open(context, 'case', delegation.claim.id, delegation.claim.id), ' ', state(delegation.claim.status))]);
    }
    context.root.replaceChildren(...[
      heading(context, '赠礼代办 ' + delegation.id,
        open(context, 'gift', delegation.sale, '本票代办'),
        open(context, 'sale', delegation.sale, delegation.sale),
        open(context, 'queue', '', '返回柜台')),
      panel('可核代办事实', pairs(values)),
      delegation.status === 'active' ? acceptForm(context, delegation, receipt) : null,
      ['active', 'bound'].includes(delegation.status) ? revokeForm(context, delegation) : null,
      panel('代办过程', table(['步骤', '岗位', '说明', '时间'], delegation.events.map(event => [
        eventNames[event.type] ?? event.type, event.actor, event.note, event.at,
      ]))),
    ].filter(Boolean));
  })();
}

function manager(context, saleId) {
  return (async () => {
    const receipt = await get('/api/sale/' + encodeURIComponent(saleId));
    if (!context.live()) return;
    const records = receipt.delegations ?? [];
    const blocked = new Set(records.filter(item => ['active', 'bound'].includes(item.status)).map(item => item.unit));
    const units = receipt.units.filter(unit => !unit.claim && !blocked.has(unit.id));
    const unit = select('单件', units.map(row =>
      [row.id, row.id + ' · ' + row.title + ' · ' + money(row.paid)]));
    const giver = input('赠礼人称呼', { maxlength: 24, placeholder: '赠礼人怎么称呼' });
    const recipient = input('受赠者称呼', { maxlength: 24, placeholder: '受赠人怎么称呼' });
    const note = textarea('代办说明');
    const output = box();
    const create = units.length ? panel('为一件童装生成代办',
      field('拟授权件位', unit),
      field('赠礼人', giver), field('受赠者', recipient),
      field('代办说明（可选）', note),
      commit('生成赠礼代办', output, () => ['/api/delegation', {
        actor: 'GIVER', sale: receipt.id, unit: unit.value,
        giver: giver.value.trim(), recipient: recipient.value.trim(), note: note.value,
      }], data => context.live() && context.show('gift', data.delegation.id)),
      output)
      : panel('为一件童装生成代办', n('p', {}, '本票件位均已在办售后或已有有效代办。'));
    context.root.replaceChildren(
      heading(context, '本票赠礼代办 ' + receipt.id,
        open(context, 'sale', receipt.id, '返回小票'),
        open(context, 'queue', '', '返回柜台')),
      panel('原票与单件权益', pairs([
        ['购买店', receipt.store], ['购买日', receipt.sold], ['整单实付', money(receipt.total)],
        ['件位分摊', '同行实付按件分摊到分，余分按件位顺序分配'],
      ])),
      create,
      panel('本票代办记录', table(['代办号', '件位', '商品', '受赠人', '状态', '售后'],
        records.map(item => [
          open(context, 'gift', item.id, item.id), item.unit, item.title, item.recipient,
          state(item.status), item.claim ? open(context, 'case', item.claim.id, item.claim.id) : '—',
        ]), '暂无赠礼代办')),
    );
  })();
}

export async function render(context) {
  if (/^D[1-9]\d*$/.test(context.id)) return detail(context, context.id);
  if (context.id) return manager(context, context.id);
  context.root.replaceChildren(
    heading(context, '赠礼代办', open(context, 'queue', '', '返回柜台')),
    panel('赠礼代办', n('p', {}, '请从原小票进入“管理本票赠礼代办”；受赠人可使用顶部导航“受赠查询”凭代办号查看获准商品与进度。')),
  );
}
