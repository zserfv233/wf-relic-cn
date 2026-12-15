#!/usr/bin/env node
/**
 * scripts/build-enemy-dict.mjs
 * 基于 DE 官方 Public Export（ExportEnemies.json + dict.en.json + dict.zh.json）
 * 生成 config/enemy-zh-locations.json（敌人官方中文名 + 阵营 + 出没/刷取地点），
 * 供 scripts/build-data.mjs 及离线增量更新使用。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT_DIR, 'config', 'enemy-zh-locations.json');
const SOURCES_FILE = path.join(ROOT_DIR, 'data', 'sources.json');
const ZH_MAP_FILE = path.join(ROOT_DIR, 'config', 'zh-map.json');

const PE_BASE = 'https://browse.wf/warframe-public-export-plus';

// 特殊命名 Boss / 刺杀 / 指数 / 入侵敌人的精准出没地点与官方/通行译名
const EXACT_ENEMY_META = {
  'h-09 efervon tank': { locationZh: '霍瓦尼亚 (1999) · 胜利广场刺杀', factionZh: '炽蛇军' },
  'h-09 apex': { locationZh: '霍瓦尼亚 (1999) · 胜利广场刺杀（隐藏困难模式）', factionZh: '炽蛇军' },
  'the sergeant': { locationZh: '火卫一 · Iliad 刺杀', factionZh: 'Corpus' },
  'captain vor': { locationZh: '水星 · Tolstoj 刺杀 / 谷神星双子刺杀', factionZh: 'Grineer' },
  'corrupted vor': { locationZh: '虚空（T4 节点随机入侵）', factionZh: '堕落者' },
  'jackal': { locationZh: '金星 · Fossa 刺杀 / 双衍王境地穴', factionZh: 'Corpus' },
  'general sargas ruk': { locationZh: '土星 · Tethys 刺杀', factionZh: 'Grineer' },
  'alad v': { locationZh: '木星 · Themisto 刺杀', factionZh: 'Corpus' },
  'mutalist alad v': { locationZh: '阋神星 · Mutalist Alad V 刺杀（需导航坐标）', factionZh: 'Infested' },
  'lephantis': { locationZh: '火卫二 · Magnacidium 刺杀', factionZh: 'Infested' },
  'kela de thaym': { locationZh: '赛德娜 · Merrow 刺杀（需审判点数）', factionZh: 'Grineer' },
  'tyl regor': { locationZh: '天王星 · Titania 刺杀', factionZh: 'Grineer' },
  'councilor vay hek': { locationZh: '地球 · Oro 刺杀', factionZh: 'Grineer' },
  'vay hek terra frame': { locationZh: '地球 · Oro 刺杀', factionZh: 'Grineer' },
  'lt lech kril': { locationZh: '火星 · War 刺杀 / 谷神星 Exta 双子刺杀', factionZh: 'Grineer' },
  'lech kril': { locationZh: '火星 · War 刺杀 / 谷神星 Exta 双子刺杀', factionZh: 'Grineer' },
  'ambulas': { locationZh: '冥王星 · Hades 刺杀', factionZh: 'Corpus' },
  'raptor': { locationZh: '欧罗巴 · Naamah 刺杀', factionZh: 'Corpus' },
  'hyena ng': { locationZh: '海王星 · Psamathe 刺杀', factionZh: 'Corpus' },
  'hyena pb': { locationZh: '海王星 · Psamathe 刺杀', factionZh: 'Corpus' },
  'hyena th': { locationZh: '海王星 · Psamathe 刺杀', factionZh: 'Corpus' },
  'hyena ln2': { locationZh: '海王星 · Psamathe 刺杀', factionZh: 'Corpus' },
  'phorid': { locationZh: 'Infested 入侵刺杀节点', factionZh: 'Infested' },
  'zealoid prelate': { locationZh: '火卫二 · Exequias 刺杀', factionZh: 'Infested' },
  'ropalolyst': { locationZh: '木星 · 绳帕洛斯刺杀（需完成奇美拉序言）', factionZh: 'Sentient' },
  'the ropalolyst': { locationZh: '木星 · 绳帕洛斯刺杀（需完成奇美拉序言）', factionZh: 'Sentient' },
  'jordas golem': { locationZh: '阋神星 · Jordas 魔像刺杀（Archwing）', factionZh: 'Infested' },
  'profit-taker orb': { locationZh: '金星 · 奥布山谷（利润收割者赏金 4 阶段）', factionZh: 'Corpus' },
  'exploiter orb': { locationZh: '金星 · 奥布山谷（12 号甲板 / 剥削者圆蛛）', factionZh: 'Corpus' },
  'eidolon teralyst': { locationZh: '地球 · 夜灵平野（夜晚三傻 · 兆力使）', factionZh: 'Sentient' },
  'eidolon gantulyst': { locationZh: '地球 · 夜灵平野（夜晚三傻 · 巨力使）', factionZh: 'Sentient' },
  'eidolon hydrolyst': { locationZh: '地球 · 夜灵平野（夜晚三傻 · 水力使）', factionZh: 'Sentient' },
  'eidolon vomvalyst': { locationZh: '地球 · 夜灵平野（夜晚）', factionZh: 'Sentient' },
  'stalker': { locationZh: '星图任务随机刺杀（追猎者）', factionZh: '追猎者' },
  'shadow stalker': { locationZh: '星图任务随机刺杀（暗影追猎者）', factionZh: '追猎者' },
  'protector stalker': { locationZh: '星图任务随机刺杀（守护追猎者）', factionZh: '追猎者' },
  'angst': { locationZh: '钢铁之路任务（侍僧随机入侵）', factionZh: '侍僧' },
  'malice': { locationZh: '钢铁之路任务（侍僧随机入侵）', factionZh: '侍僧' },
  'mania': { locationZh: '钢铁之路任务（侍僧随机入侵）', factionZh: '侍僧' },
  'misery': { locationZh: '钢铁之路任务（侍僧随机入侵）', factionZh: '侍僧' },
  'torment': { locationZh: '钢铁之路任务（侍僧随机入侵）', factionZh: '侍僧' },
  'violence': { locationZh: '钢铁之路任务（侍僧随机入侵）', factionZh: '侍僧' },
  'vem tabook': { nameZh: '维姆·塔布克（三霸）', locationZh: 'Grineer 任务随机入侵（三霸）', factionZh: 'Grineer' },
  'leekter': { nameZh: '里克特（三霸）', locationZh: 'Grineer 任务随机入侵（三霸）', factionZh: 'Grineer' },
  'shik tal': { nameZh: '希克·塔尔（三霸）', locationZh: 'Grineer 任务随机入侵（三霸）', factionZh: 'Grineer' },
  'zanuka hunter': { locationZh: 'Corpus 任务随机入侵（Zanuka 猎手）', factionZh: 'Corpus' },
  'wolf of saturn six': { locationZh: '土星六号之狼（信标召唤）', factionZh: 'Grineer' },
  'arbitration shield drone': { locationZh: '仲裁任务', factionZh: '仲裁者' },
  'feyarch specter': { locationZh: '地球 · 落银树庭圣坛（使用药剂召唤）', factionZh: '魅影' },
  'knave specter': { locationZh: '地球 · 落银树庭圣坛（使用药剂召唤）', factionZh: '魅影' },
  'orphid specter': { locationZh: '地球 · 落银树庭圣坛（使用药剂召唤）', factionZh: '魅影' },
  'sprag': { locationZh: '虚空破坏任务（双子小 Boss）', factionZh: 'Grineer' },
  'ven\'kra tel': { locationZh: '虚空破坏任务（双子小 Boss）', factionZh: 'Grineer' },
  'lynx': { locationZh: '虚空破坏任务（Corpus 门后小 Boss）', factionZh: 'Corpus' },
  'jugulus': { locationZh: '火卫二 · 魔胎之境（殁世幽都）', factionZh: 'Infested' },
  'juggernaut': { locationZh: 'Infested 任务（吼叫后快速击杀触发）', factionZh: 'Infested' },
  'juggernaut behemoth': { locationZh: '火卫二 · 魔胎之境 / 刺杀', factionZh: 'Infested' },
  'hemocyte': { locationZh: '地球 · 夜灵平野（瘟疫之星活动）', factionZh: 'Infested' },
  'kavat': { nameZh: '野生库娃', locationZh: '火卫二 · Orokin 遗迹任务', factionZh: '野生生物' },
  'feral kavat': { locationZh: '火卫二 · Orokin 遗迹任务', factionZh: '野生生物' },
  'kubrow': { nameZh: '野生库狛', locationZh: '地球 · 森林节点（破坏库狛巢穴）', factionZh: '野生生物' },
  'feral kubrow': { locationZh: '地球 · 森林节点（破坏库狛巢穴）', factionZh: '野生生物' },
  'desert skate': { locationZh: '火星 · 荒漠节点', factionZh: '野生生物' },
  'ravenous void angel': { nameZh: '贪婪虚空天使', locationZh: '扎里曼号（休眠天使唤醒 / 赏金）', factionZh: '虚空' },
  'void angel': { locationZh: '扎里曼号（休眠天使唤醒 / 赏金）', factionZh: '虚空' },
  'ravenous golden maw': { nameZh: '贪婪黄金喉兽', locationZh: '双衍王境 / 内战系列任务', factionZh: 'Orokin' },
  'lyon allard': { locationZh: '霍瓦尼亚 (1999) / 特别任务', factionZh: '1999' },
  'marie leroux': { locationZh: '霍瓦尼亚 (1999) / 特别任务', factionZh: '1999' },
  'tamm': { nameZh: '塔姆（指数经纪人）', locationZh: '海王星 · 指数之场', factionZh: 'Corpus' },
  'dorakk': { nameZh: '多拉克', locationZh: 'Grineer 特别任务', factionZh: 'Grineer' },
  'jarka lar': { nameZh: '贾卡·拉尔', locationZh: '九重天 / 特别任务', factionZh: 'Grineer' },
  'archimedean itzam': { nameZh: '阿基米德·伊扎姆', locationZh: '塔乌星系（Tau）', factionZh: 'Orokin' },
  'engineer': { nameZh: '工程师', locationZh: 'Corpus 星图节点', factionZh: 'Corpus' },
  'shield drone': { nameZh: '护盾无人机', locationZh: 'Corpus / 虚空节点', factionZh: 'Corpus' },
  'breacher moa': { nameZh: '突击恐鸟', locationZh: 'Corpus 战舰节点', factionZh: 'Corpus' },
  'striker moa': { nameZh: '打击恐鸟', locationZh: 'Corpus 战舰节点', factionZh: 'Corpus' },
  'corpus mining turret': { nameZh: 'Corpus 采矿炮台', locationZh: '金星 · 奥布山谷 / Corpus 节点', factionZh: 'Corpus' },
  'corpus cargo ship': { nameZh: 'Corpus 货运飞船', locationZh: '九重天（Corpus 比邻星）', factionZh: 'Corpus' }
};

// 海王星指数之场经纪人
const INDEX_BROKERS = new Set([
  'ved xol', 'nako xol', 'pelna cade', 'lockjaw & sol', 'jad teran', 'azoth',
  'auditor', 'jen dro', 'derim zahn', 'm-w.a.m.', 'tia mayn', 'armis ulta',
  'dru pesfor', 'rana del', '002-er', 'broker', 'tamm'
]);

const FACTION_ZH = {
  Grineer: 'Grineer',
  Corpus: 'Corpus',
  Infestation: 'Infested',
  Infested: 'Infested',
  Orokin: '堕落者 / Orokin',
  Sentient: 'Sentient',
  Narmer: '合一众',
  MITW: '低语者',
  Scaldra: '炽蛇军',
  Techrot: '科腐者',
  Duviri: '双衍王境',
  Stalker: '追猎者 / 侍僧',
  Anarch: '塔乌自由派'
};

// 常见敌人词头中译（用于 DE 掉落表变体名拼装）
const PREFIX_ZH = [
  ['Elite ', '精英'],
  ['Kuva ', '赤毒'],
  ['Terra ', '大地'],
  ['Tusk ', '巨牙'],
  ['Frontier ', '前线'],
  ['Arid ', '荒漠'],
  ['Drekar ', '德雷卡尔'],
  ['Deimos ', '火卫二'],
  ['Corrupted ', '堕落'],
  ['Narmer ', '合一众'],
  ['Amalgam ', '融合体'],
  ['Juno ', '朱诺'],
  ['Vapos ', '瓦波斯'],
  ['Kosma ', '科斯玛'],
  ['Gyre ', '旋涡'],
  ['Exo ', '外星'],
  ['Taro ', '塔罗'],
  ['Axio ', '阿克西奥'],
  ['Vorac ', '沃拉克'],
  ['Orm ', '奥姆'],
  ['Ancient ', '远古'],
  ['Ravenous ', '贪婪'],
  ['Asteroid ', '小行星'],
  ['Sump ', '泥沼'],
  ['Drowner ', '溺亡'],
  ['Alliance ', '联盟'],
  ['Bladeswarm ', '刃群'],
  ['Bloodfrenzy ', '血狂'],
  ['Nascent ', '初生'],
  ['Juvenile ', '幼体'],
  ['Mature ', '成熟'],
  ['Apex ', '王者']
];

function inferLocationZh(enemyName, faction, paths = []) {
  const clean = enemyName.replace(/\s*\([^)]+\)\s*$/g, '').trim();
  const low = clean.toLowerCase();

  if (EXACT_ENEMY_META[low]?.locationZh) return EXACT_ENEMY_META[low].locationZh;
  if (INDEX_BROKERS.has(low)) return '海王星 · 指数之场';

  const joinedPaths = paths.join(' | ');

  // 1) 精准名称前缀优先（比宽泛路径更细，如比邻星细分星球）
  if (/^scaldra\b/i.test(clean)) return '霍瓦尼亚 (1999) · 炽蛇军任务';
  if (/^techrot\b/i.test(clean)) return '霍瓦尼亚 (1999) · 科腐者任务';
  if (/^kuva lich\b/i.test(clean)) return '赤毒玄骸领地任务';
  if (/^kuva\b/i.test(clean)) return '赤毒要塞 / 赤毒虹吸器';
  if (/^terra\b/i.test(clean)) return '金星 · 奥布山谷（福尔图娜）';
  if (/^tusk\b/i.test(clean)) return '地球 · 夜灵平野（希图斯）';
  if (/^ghoul\b/i.test(clean)) return '地球 · 夜灵平野（尸鬼净化）';
  if (/^deimos\b/i.test(clean)) return '火卫二 · 魔胎之境（殁世幽都）';
  if (/^drekar\b/i.test(clean)) return '天王星 · 海底实验室';
  if (/^frontier\b/i.test(clean)) return '地球 · Grineer 森林节点';
  if (/^arid\b/i.test(clean)) return '火星 / 火卫一 · 荒漠节点';
  if (/^amalgam\b|^vapos\b/i.test(clean)) return '木星 · 气体城市';
  if (/^juno\b/i.test(clean)) return 'Corpus 战舰（金星/海王星/冥王星等）';
  if (/^corrupted\b/i.test(clean)) return '虚空 / 虚空裂缝';
  if (/^narmer\b/i.test(clean)) return '合一众赏金（平野/山谷）· 执刑官猎杀';
  if (/^executioner\b/i.test(clean)) return '赛德娜 · 拉斯姆竞技场';
  if (/^kosma\b/i.test(clean)) return '九重天 · 地球比邻星';
  if (/^gyre\b/i.test(clean)) return '九重天 · 土星比邻星';
  if (/^exo\b/i.test(clean)) return '九重天 · 面纱比邻星（Grineer）';
  if (/^taro\b/i.test(clean)) return '九重天 · 金星比邻星';
  if (/^axio\b/i.test(clean)) return '九重天 · 海王星比邻星';
  if (/^vorac\b/i.test(clean)) return '九重天 · 冥王星比邻星';
  if (/^orm\b/i.test(clean)) return '九重天 · 面纱比邻星（Corpus）';
  if (/^demolisher|^demolyst/i.test(clean)) return '中断任务（爆破使）';
  if (/thrax/i.test(clean)) return '扎里曼号 / 月球结合生存 / 双衍王境';
  if (/^eidolon\b/i.test(clean)) return '地球 · 夜灵平野（夜晚三傻）';
  if (/^drowner\b|^anarch\b|^hokra-|^commandeered\b/i.test(clean)) return '塔乌星系 · 佩里塔叛乱（Tau）';
  if (/^sump\b|membroid|scrofa/i.test(clean)) return '金星 · 深矿（奥布山谷地下赏金）';
  if (/^bladeswarm\b|^bloodfrenzy\b/i.test(clean)) return '九重天 / 特别活动任务';

  // 2) Lotus Avatar 路径判定
  if (joinedPaths.includes('WF1999Lasrian')) return '霍瓦尼亚 (1999) · 炽蛇军任务';
  if (joinedPaths.includes('WF1999Infested')) return '霍瓦尼亚 (1999) · 科腐者任务';
  if (joinedPaths.includes('ManInTheWall') || joinedPaths.includes('EntratiLab')) return '火卫二 · 阿尔布雷希特实验室（低语者）';
  if (joinedPaths.includes('Zariman')) return '扎里曼号';
  if (joinedPaths.includes('Duviri')) return '双衍王境';
  if (joinedPaths.includes('NokkoColony')) return '金星 · 深矿（奥布山谷地下赏金）';
  if (joinedPaths.includes('/Tau/')) return '塔乌星系 · 佩里塔叛乱（Tau）';
  if (joinedPaths.includes('Acolytes')) return '钢铁之路任务（侍僧随机入侵）';
  if (joinedPaths.includes('Grineer/Eidolon')) return '地球 · 夜灵平野（希图斯）';
  if (joinedPaths.includes('Sentients/Eidolon')) return '地球 · 夜灵平野（夜晚三傻）';
  if (joinedPaths.includes('Grineer/Ghouls')) return '地球 · 夜灵平野（尸鬼净化）';
  if (joinedPaths.includes('Corpus/Venus')) return '金星 · 奥布山谷（福尔图娜）';
  if (joinedPaths.includes('InfestedMicroplanet')) return '火卫二 · 魔胎之境（殁世幽都）';
  if (joinedPaths.includes('Grineer/Fortress')) return '赤毒要塞 / 赤毒虹吸器';
  if (joinedPaths.includes('Corpus/GasCity') || joinedPaths.includes('Corpus/Amalgams')) return '木星 · 气体城市';
  if (joinedPaths.includes('Corpus/CorpusShipRemastered')) return 'Corpus 战舰（金星/海王星/冥王星等）';
  if (joinedPaths.includes('Grineer/SeaLab')) return '天王星 · 海底实验室';
  if (joinedPaths.includes('Grineer/Forest')) return '地球 · Grineer 森林节点';
  if (joinedPaths.includes('Grineer/Desert')) return '火星 / 火卫一 · 荒漠节点';
  if (joinedPaths.includes('Grineer/RailJack') || joinedPaths.includes('SpaceBattles/Grineer')) return '九重天（Grineer 比邻星）';
  if (joinedPaths.includes('Corpus/Railjack') || joinedPaths.includes('SpaceBattles/Corpus')) return '九重天（Corpus 比邻星）';
  if (joinedPaths.includes('Grineer/Narmer') || joinedPaths.includes('Corpus/Narmer')) return '合一众赏金（平野/山谷）· 执刑官猎杀';
  if (joinedPaths.includes('GrineerChampions')) return '赛德娜 · 拉斯姆竞技场';
  if (joinedPaths.includes('CorpusChampions')) return '海王星 · 指数之场';
  if (joinedPaths.includes('Disruption')) return '中断任务（爆破使）';
  if (joinedPaths.includes('Sentients/')) return '月球 / 面纱比邻星 / 结合点（Sentient）';

  // 3) 阵营兜底
  if (faction === 'Scaldra') return '霍瓦尼亚 (1999) · 炽蛇军任务';
  if (faction === 'Techrot') return '霍瓦尼亚 (1999) · 科腐者任务';
  if (faction === 'MITW') return '火卫二 · 阿尔布雷希特实验室（低语者）';
  if (faction === 'Anarch') return '塔乌星系 · 佩里塔叛乱（Tau）';
  if (faction === 'Duviri') return '双衍王境';
  if (faction === 'Narmer') return '合一众赏金 / 执刑官猎杀';
  if (faction === 'Orokin') return '虚空 / 虚空裂缝';
  if (faction === 'Sentient') return '月球 / 面纱比邻星（Sentient）';
  if (faction === 'Stalker') return '钢铁之路 / 星图随机入侵';
  if (faction === 'Grineer') return 'Grineer 星图节点（地球/火星/谷神星/土星/赛德娜）';
  if (faction === 'Corpus') return 'Corpus 星图节点（金星/木星/欧罗巴/海王星/冥王星）';
  if (faction === 'Infestation' || faction === 'Infested') return 'Infested 节点（火卫二/阋神星/黑暗地带）';

  // 4) 无路径无阵营时的关键词兜底
  if (/raknoid|moa|osprey|crewman|bursa|hyena|raptor|scrambus|comba|machinist|optio|vertec|harpi|gox|nemes|weaver/i.test(clean)) {
    return 'Corpus 星图 / 九重天节点';
  }
  if (/lancer|trooper|butcher|heavy gunner|bombard|napalm|scorpion|ballista|seeker|commander|hellion|eviscerator|bailiff|dreg|outrider|ramsled|crewship|powerclaw|thumper|roller|carabus|grenadier/i.test(clean)) {
    return 'Grineer 星图 / 九重天节点';
  }
  if (/crawler|charger|runner|leaper|ancient|brood|boiler|mutalist|maggot|undying/i.test(clean)) {
    return 'Infested 节点（火卫二/阋神星/黑暗地带）';
  }
  if (/lyst$/i.test(clean)) return '月球 / 面纱比邻星 / 塔乌（Sentient）';
  return '星图 / 特别任务敌人';
}

function translateLevelSuffix(suffix) {
  if (!suffix) return '';
  const m = suffix.match(/^\(Level\s+([^)]+)\)$/i);
  if (m) return `（${m[1]} 级）`;
  if (/^\(Special\)$/i.test(suffix)) return '（特殊）';
  return ` ${suffix}`;
}

export async function buildEnemyDictionary() {
  const [enDict, zhDict, expEnemies] = await Promise.all([
    fetch(`${PE_BASE}/dict.en.json`).then(r => { if (!r.ok) throw new Error(`dict.en ${r.status}`); return r.json(); }),
    fetch(`${PE_BASE}/dict.zh.json`).then(r => { if (!r.ok) throw new Error(`dict.zh ${r.status}`); return r.json(); }),
    fetch(`${PE_BASE}/ExportEnemies.json`).then(r => { if (!r.ok) throw new Error(`ExportEnemies ${r.status}`); return r.json(); })
  ]);

  const avatarByEn = new Map();
  for (const [ap, av] of Object.entries(expEnemies.avatars || {})) {
    const en = String(enDict[av.name] || av.name || '').trim();
    const zh = String(zhDict[av.name] || '').trim();
    if (!en) continue;
    const low = en.toLowerCase();
    if (!avatarByEn.has(low)) avatarByEn.set(low, { zh, faction: av.faction || '', paths: [] });
    const entry = avatarByEn.get(low);
    if (!entry.zh && zh && /[\u4e00-\u9fff]/.test(zh)) entry.zh = zh;
    if (!entry.faction && av.faction) entry.faction = av.faction;
    entry.paths.push(ap);
  }

  const dictByEn = new Map();
  for (const [k, en] of Object.entries(enDict)) {
    const zh = zhDict[k];
    if (typeof en === 'string' && typeof zh === 'string' && en.trim() && /[\u4e00-\u9fff]/.test(zh)) {
      const low = en.trim().toLowerCase();
      if (!dictByEn.has(low) || /Enemy|Avatar|NPC|Agent|Boss|Game\//i.test(k)) {
        dictByEn.set(low, zh.trim());
      }
    }
  }

  const existingZhMap = fs.existsSync(ZH_MAP_FILE)
    ? JSON.parse(fs.readFileSync(ZH_MAP_FILE, 'utf8')).enemies || {}
    : {};

  const sources = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
  const enemyNames = [...new Set(sources.filter(s => s.type === 'enemy' && s.enemyName).map(s => s.enemyName))];

  const lookupBaseZh = (name) => {
    const low = name.toLowerCase();
    if (EXACT_ENEMY_META[low]?.nameZh) return { zh: EXACT_ENEMY_META[low].nameZh, src: 'curated_enemy_zh' };
    const av = avatarByEn.get(low);
    if (av?.zh) return { zh: av.zh, src: 'de_public_export' };
    if (dictByEn.has(low)) return { zh: dictByEn.get(low), src: 'de_public_export_dict' };
    if (existingZhMap[name]?.nameZh) return { zh: existingZhMap[name].nameZh, src: existingZhMap[name].zhSource || 'zh_map' };
    // Try prefix composition
    for (const [pfxEn, pfxZh] of PREFIX_ZH) {
      if (name.toLowerCase().startsWith(pfxEn.toLowerCase())) {
        const rest = name.slice(pfxEn.length).trim();
        if (!rest) continue;
        const inner = lookupBaseZh(rest);
        if (inner && /[\u4e00-\u9fff]/.test(inner.zh)) {
          return { zh: `${pfxZh}${inner.zh}`, src: `composed:${inner.src}` };
        }
      }
    }
    return null;
  };

  const result = {};
  let zhCount = 0;
  let locCount = 0;

  for (const rawName of enemyNames.sort()) {
    const suffixMatch = rawName.match(/\s*(\((?:Level\s+[^)]+|Special|Nightmare)\))\s*$/i);
    const suffixRaw = suffixMatch ? suffixMatch[1] : '';
    const baseName = suffixRaw ? rawName.slice(0, rawName.length - suffixMatch[0].length).trim() : rawName.trim();
    const lowBase = baseName.toLowerCase();

    const av = avatarByEn.get(lowBase) || avatarByEn.get(rawName.trim().toLowerCase());
    const found = lookupBaseZh(rawName.trim()) || lookupBaseZh(baseName);
    const hasParenInFound = found ? /[（(]/.test(found.zh) : false;
    const nameZh = found
      ? (hasParenInFound || !suffixRaw ? found.zh : `${found.zh}${translateLevelSuffix(suffixRaw)}`)
      : rawName;
    const zhSource = found ? found.src : 'en_fallback';

    const factionRaw = av?.faction || '';
    const factionZh = EXACT_ENEMY_META[lowBase]?.factionZh || FACTION_ZH[factionRaw] || '';
    const locationZh = inferLocationZh(baseName, factionRaw, av?.paths || []);

    if (/[\u4e00-\u9fff]/.test(nameZh)) zhCount += 1;
    if (locationZh) locCount += 1;

    result[rawName] = {
      nameZh,
      factionZh,
      locationZh,
      zhSource
    };
  }

  const outObj = {
    _meta: {
      source: `${PE_BASE}/ExportEnemies.json`,
      generatedAt: new Date().toISOString(),
      totalEnemies: enemyNames.length,
      chineseMatched: zhCount,
      locationMatched: locCount
    },
    enemies: result
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(outObj, null, 2) + '\n', 'utf8');
  console.log(`✅ 生成 ${OUT_FILE}: 共 ${enemyNames.length} 个敌人，中文名 ${zhCount}/${enemyNames.length} (${((zhCount/enemyNames.length)*100).toFixed(1)}%)，出没地点 ${locCount}/${enemyNames.length}`);
  return outObj;
}

export function applyEnemyDictToDataFiles(enemyDictObj) {
  const enemiesMap = enemyDictObj?.enemies || {};
  const enrichSource = (src) => {
    if (!src || src.type !== 'enemy' || !src.enemyName) return false;
    const info = enemiesMap[src.enemyName];
    if (!info) return false;
    const enemyZh = info.nameZh || src.enemyName;
    const zhSource = info.zhSource || 'en_fallback';
    src.enemyNameZh = enemyZh;
    src.enemyNameZhSource = zhSource;
    src.nameZh = `敌人: ${enemyZh}`;
    src.zhSource = zhSource.startsWith('en_') ? zhSource : `composed:enemy:${zhSource}`;
    src.enemyLocationZh = info.locationZh || '';
    src.enemyFactionZh = info.factionZh || '';
    return true;
  };

  // 1) data/sources.json
  const sources = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
  const sourceById = new Map();
  let updatedSources = 0;
  for (const s of sources) {
    if (enrichSource(s)) updatedSources += 1;
    sourceById.set(s.id, s);
  }
  fs.writeFileSync(SOURCES_FILE, JSON.stringify(sources, null, 2) + '\n', 'utf8');

  // 2) data/mods.json, data/arcanes.json, data/rivens.json
  const patchDropList = (filePath) => {
    if (!fs.existsSync(filePath)) return 0;
    const arr = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    let count = 0;
    for (const item of arr) {
      for (const ds of item.dropSources || []) {
        if (ds.sourceType !== 'enemy') continue;
        const src = sourceById.get(ds.sourceId);
        if (!src) continue;
        ds.nameZh = src.nameZh;
        ds.zhSource = src.zhSource;
        ds.locationZh = src.enemyLocationZh || null;
        ds.factionZh = src.enemyFactionZh || null;
        count += 1;
      }
    }
    fs.writeFileSync(filePath, JSON.stringify(arr, null, 2) + '\n', 'utf8');
    return count;
  };

  const modRefs = patchDropList(path.join(ROOT_DIR, 'data', 'mods.json'));
  const arcaneRefs = patchDropList(path.join(ROOT_DIR, 'data', 'arcanes.json'));
  const rivenRefs = patchDropList(path.join(ROOT_DIR, 'data', 'rivens.json'));

  // 3) data/search-index.json
  const searchFile = path.join(ROOT_DIR, 'data', 'search-index.json');
  let searchUpdated = 0;
  if (fs.existsSync(searchFile)) {
    const idx = JSON.parse(fs.readFileSync(searchFile, 'utf8'));
    for (const entry of idx) {
      if (entry.type !== 'source') continue;
      const src = sourceById.get(entry.id);
      if (!src || src.type !== 'enemy') continue;
      entry.zhName = src.nameZh;
      if (src.enemyLocationZh) entry.locationZh = src.enemyLocationZh;
      searchUpdated += 1;
    }
    fs.writeFileSync(searchFile, JSON.stringify(idx) + '\n', 'utf8');
  }

  console.log(`✅ 已回写敌人中文与出没地点: sources=${updatedSources}, mods=${modRefs}, arcanes=${arcaneRefs}, rivens=${rivenRefs}, searchIndex=${searchUpdated}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  buildEnemyDictionary()
    .then(obj => {
      if (process.argv.includes('--apply')) {
        applyEnemyDictToDataFiles(obj);
      }
    })
    .catch(err => {
      console.error('❌ 生成敌人中文字典失败:', err);
      process.exit(1);
    });
}
