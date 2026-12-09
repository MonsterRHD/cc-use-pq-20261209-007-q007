import { n, get, money, panel, pairs, state, table, input, field } from './dom.js';
import { open } from './gateway.js';

function codeEntry(context) {
  const code = input('代办号', { placeholder: '例如 D1', maxlength: 40, autocomplete: 'off' });
  const form = n('form', {
    onsubmit: event => {
      event.preventDefault();
      const key = code.value.trim().toUpperCase();
      if (key) context.show('delegate', key);
    },
  }, field('代办号', code), n('button', { type: 'submit', class: 'primary' }, '查询我的代办'));
  context.root.replaceChildren(
    n('div', { class: 'heading' }, n('h2', {}, '受赠代办查询'), open(context, 'queue', '', '返回柜台')),
    panel('凭代办号查看', n('p', {}, '代办号由赠礼人提供（形如 D1）。这里只显示获准的那一件童装、验收进度与交件后的办理结果。'), form),
  );
}

function resultPanel(result) {
  if (!result) return null;
  const lines = [
    ['办理类型', state(result.kind)],
    ['结算凭证', result.reference],
    ['办理时间', result.at],
  ];
  if (result.kind === 'refund') {
    lines.unshift(['退款金额', money(result.value)]);
    lines.push(['归属说明', '按该件在原小票的实际单件实付 ' + money(result.paid) + ' 归属原付款渠道办理']);
  } else {
    lines.unshift(['换出规格', result.replacementTitle ?? result.replacement]);
    lines.push(['款项', '换货不产生退款，原单件实付 ' + money(result.paid) + ' 已对应换货']);
  }
  return panel('交件后的办理结果', pairs(lines));
}

export async function render(context) {
  if (!context.id) {
    codeEntry(context);
    return;
  }
  const view = await get('/api/delegate/' + encodeURIComponent(context.id));
  if (!context.live()) return;
  const refresh = n('button', { type: 'button', onclick: () => context.refresh() }, '刷新进度');
  context.root.replaceChildren(...[
    n('div', { class: 'heading' },
      n('h2', {}, '我的赠礼代办 ' + view.id),
      n('div', { class: 'heading-links' }, refresh, open(context, 'delegate', '', '换一个代办号'))),
    panel('获准商品（仅此一件）', pairs([
      ['状态', state(view.status)],
      ['商品', view.item.title],
      ['件位', view.item.unit],
      ['该件原实付', money(view.item.paid)],
      ['购买门店', view.store],
      ['购买日', view.sold],
      ['赠礼人', view.giver],
    ])),
    panel('我的验收进度', pairs([['当前进度', n('span', { class: 'tag ' + view.progress.key }, view.progress.label)]]),
      table(['时间', '环节', '岗位', '说明'], view.timeline.map(row => [row.at, row.stage, row.actor, row.note]),
        '暂无进度记录')),
    resultPanel(view.result),
    (view.status === 'revoked' || view.status === 'superseded')
      ? panel('代办已失效', n('p', { role: 'status' }, view.progress.label + '。如有疑问请联系赠礼人或柜台。'))
      : null,
  ].filter(Boolean));
}
