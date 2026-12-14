import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmptySnapshot, setEntryQuantity } from '../js/lib/inventory.js';
import { buildPrimeSetsCatalog, convertLegacyChatgptBackup } from '../js/lib/prime-planner.js';
import {
  buildQuickSyncUrl,
  encodeQuickSyncToken,
  decodeQuickSyncToken,
  extractQuickSyncToken,
  mergeQuickSyncIntoLocal
} from '../js/lib/quick-share.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

describe('零配置跨设备一键同步链接与口令 (Quick Share Sync)', () => {
  it('可将库存、Prime 目标与已获得段位状态压缩为链接并无损还原', async () => {
    let snap = createEmptySnapshot();
    snap = setEntryQuantity(snap, { kind: 'relic', id: 'lith_a1', variant: 'radiant', qty: 4 });
    snap = setEntryQuantity(snap, { kind: 'item', id: 'glaive_prime_blade', variant: '', qty: 2 });
    snap = setEntryQuantity(snap, { kind: 'arcane', id: 'arcane_energize', variant: 'r5', qty: 1 });

    const { token, url } = await buildQuickSyncUrl('https://zserfv233.github.io/wf-relic-cn/#view=inventory', {
      snapshot: snap,
      primeTargets: ['glaive_prime', 'nikana_prime'],
      craftedStates: { nikana_prime: 'xp_done', volt_prime: 'crafted' }
    });

    assert.match(token, /^WFS[01]\.[A-Za-z0-9_-]+$/);
    assert.ok(url.startsWith('https://zserfv233.github.io/wf-relic-cn/#sync=WFS'));

    // 支持直接从微信/QQ 转发的完整文字中提取口令
    const pasted = `这是我的 Warframe 库存：${url} 点开就能看`;
    assert.strictEqual(extractQuickSyncToken(pasted), token);

    const decoded = await decodeQuickSyncToken(pasted);
    assert.strictEqual(decoded.itemCount, 3);
    assert.strictEqual(decoded.totalPieces, 7);
    assert.strictEqual(decoded.snapshot.entries['relic:lith_a1:radiant'].qty, 4);
    assert.strictEqual(decoded.snapshot.entries['item:glaive_prime_blade'].qty, 2);
    assert.strictEqual(decoded.snapshot.entries['arcane:arcane_energize:r5'].qty, 1);
    assert.deepStrictEqual(decoded.primeTargets, ['glaive_prime', 'nikana_prime']);
    assert.deepStrictEqual(decoded.craftedStates, { nikana_prime: 'xp_done', volt_prime: 'crafted' });
  });

  it('合并到已有本地库存时保留本机其他物品且不丢失', async () => {
    const localSnap = setEntryQuantity(createEmptySnapshot(), {
      kind: 'mod',
      id: 'serration',
      variant: 'r10',
      qty: 1,
      now: 1000
    });
    const remoteSnap = setEntryQuantity(createEmptySnapshot(), {
      kind: 'item',
      id: 'nikana_prime_blueprint',
      variant: '',
      qty: 3,
      now: 2000
    });

    const token = await encodeQuickSyncToken({
      snapshot: remoteSnap,
      primeTargets: ['nikana_prime'],
      craftedStates: { glaive_prime: 'mastered' }
    });
    const decoded = await decodeQuickSyncToken(token, { now: 3000 });
    const merged = mergeQuickSyncIntoLocal({
      localSnapshot: localSnap,
      localPrimeTargets: ['volt_prime'],
      localCraftedStates: { volt_prime: 'crafted' },
      decoded
    });

    assert.strictEqual(merged.snapshot.entries['mod:serration:r10'].qty, 1);
    assert.strictEqual(merged.snapshot.entries['item:nikana_prime_blueprint'].qty, 3);
    assert.deepStrictEqual(merged.primeTargets, ['nikana_prime', 'volt_prime']);
    assert.deepStrictEqual(merged.craftedStates, { volt_prime: 'crafted', glaive_prime: 'mastered' });
  });

  it('新人界面默认展示极简同步链接入口，且所有进阶云配置默认收起', () => {
    const html = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    assert.ok(html.includes('id="btn-modal-copy-sync-link"'), '弹窗必须提供一键复制同步链接按钮');
    assert.ok(html.includes('id="btn-inv-copy-sync-link"'), '库存页必须提供一键复制同步链接按钮');
    assert.ok(!html.includes('<details id="auth-sb-config-details" class="hub-details" open'), 'Supabase 配置不得默认展开');
    assert.ok(!html.includes('<details id="auth-cloud-advanced-details" class="hub-details" open'), '进阶云账号面板不得默认展开');
    assert.ok(html.includes('id="guide-modal"') && html.includes('id="btn-open-guide-modal"'), '网站必须提供醒目的新手使用指南入口与弹窗');
    assert.ok(html.includes('data-collapse-key="inv-guide"'), '库存页必须包含可折叠的新手使用指南');
  });

  it('虚构示例仓库 data/sample-inventory.json 可无损转换，且公开发布目录不得包含个人 owner-inventory.json（P1-06）', () => {
    const relics = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/relics.json'), 'utf8'));
    const sets = buildPrimeSetsCatalog(relics.items);
    assert.ok(sets.some(s => s.id === 'galariak_prime'), '应包含加拉亚 Prime 配方');
    assert.ok(sets.some(s => s.id === 'sagek_prime'), '应包含杀格 Prime 配方');

    assert.strictEqual(
      fs.existsSync(path.join(ROOT_DIR, 'data/owner-inventory.json')),
      false,
      '仓库中不得保留个人预置库存 data/owner-inventory.json'
    );

    const raw = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data/sample-inventory.json'), 'utf8'));
    assert.strictEqual(raw.sample, true, '示例数据必须显式标记为虚构样例');
    const conv = convertLegacyChatgptBackup(raw, createEmptySnapshot(), sets);
    assert.ok(conv);
    assert.strictEqual(conv.targetIds.length, 2);
    assert.strictEqual(conv.stats.parts, 4);
  });
});
