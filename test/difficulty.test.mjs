// 活的难度和型号配不配：放行表、没列到的型号、旧配置键、单次放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fittingEfforts, gradeOf, gradeText, harder, misfit, tooWeak } from '../src/difficulty.mjs';
import { chooseAccount, judgeAccounts, modelText, permitsNeeded, Rejected } from '../src/selection.mjs';
import { resolveConfig } from '../src/config.mjs';

const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const tiers = { ai: { hard: '^big', daily: '^mid$', fast: '^small$' }, other: { daily: '^plain$' } };
const grade = (model, client = 'ai') => gradeOf(client, model, { tiers });
const allowed = (difficulty, model, efforts = ALL) => fittingEfforts(difficulty, { grade: grade(model), efforts });

test('放行表：三种难度各放行哪几档型号、哪些思考档位', () => {
  assert.deepEqual({ small: allowed('easy', 'small'), mid: allowed('easy', 'mid'), big: allowed('easy', 'big') }, { small: ['low', 'medium'], mid: ['low', 'medium'], big: null });
  assert.deepEqual({ small: allowed('normal', 'small'), mid: allowed('normal', 'mid'), big: allowed('normal', 'big') }, { small: null, mid: ['medium', 'high', 'xhigh', 'max'], big: null });
  assert.deepEqual({ small: allowed('hard', 'small'), mid: allowed('hard', 'mid'), big: allowed('hard', 'big') }, { small: null, mid: ['high', 'xhigh', 'max'], big: ['medium', 'high', 'xhigh', 'max'] });
  assert.match(misfit('normal', { grade: grade('big'), efforts: ALL, effort: 'high' }), /攻坚档，「普通」的活只用日常档/);
  assert.match(misfit('hard', { grade: grade('mid'), efforts: ALL, effort: 'medium' }), /「难」的活用日常档型号，档位要 high 以上，选的是 medium/);
  assert.match(misfit('hard', { grade: grade('big'), efforts: ALL, effort: 'low' }), /「难」的活用攻坚档型号，档位要 medium 以上，选的是 low/);
  assert.match(misfit('easy', { grade: grade('mid'), efforts: ALL, effort: 'high' }), /「简单」的活用日常档型号，档位要不高于 medium，选的是 high/);
});

test('不分档位的只按型号档判；没有起点档这一档的，比它低的最近一档也算够', () => {
  assert.deepEqual(['easy', 'normal', 'hard'].map((d) => allowed(d, 'mid', [])), [[], [], []]);
  assert.deepEqual(['easy', 'normal', 'hard'].map((d) => allowed(d, 'small', [])), [[], null, null]);
  assert.deepEqual(allowed('normal', 'mid', ['low']), ['low'], '只有 low 的日常型号');
  assert.deepEqual(allowed('hard', 'big', ['low', 'medium']), ['medium'], '有起点档的不放宽');
  assert.deepEqual(allowed('hard', 'mid', ['low', 'medium']), ['medium'], '只放宽到最近的一档');
  assert.deepEqual(allowed('easy', 'mid', ['high']), ['high'], '没有 medium 及以下的，简单的活只看型号档');
  const three = ['low', 'high', 'max']; // k3、kimi-for-coding、k3.1-pro 这样没有 medium 的
  assert.deepEqual(['easy', 'normal', 'hard'].map((d) => allowed(d, 'mid', three)), [['low'], three, ['high', 'max']]);
  assert.deepEqual(['easy', 'normal', 'hard'].map((d) => allowed(d, 'big', three)), [null, null, three]);
});

test('没列到的型号按日常算并说明没定档；整个没配置只按思考档位判；旧键还能读', () => {
  assert.deepEqual([grade('brand-new'), gradeText(grade('brand-new')), gradeText(grade('BIG-2'))], [{ grade: 'daily', listed: false }, '没定档', '攻坚']);
  assert.deepEqual(grade('x', 'nobody'), { grade: 'daily', listed: false });
  assert.equal(gradeOf('ai', 'big', {}), null);
  assert.deepEqual(['easy', 'normal', 'hard'].map((d) => fittingEfforts(d, { grade: null, efforts: ALL })), [['low', 'medium'], ['medium', 'high', 'xhigh', 'max'], ['high', 'xhigh', 'max']]);
  const old = { ai: { pattern: '^big', daily: 'mid' } };
  assert.deepEqual([gradeOf('ai', 'big', { old }).grade, gradeOf('ai', 'small', { old }).listed], ['hard', false]);
  assert.equal(gradeOf('ai', 'small', { tiers, old }).grade, 'fast', '两个都写时看新键');
  assert.deepEqual([modelText({ model: 'big', efforts: ['low'], grade: grade('big') }), modelText({ model: 'x', efforts: [] })], ['big[low]·攻坚', 'x[none]']);
});

test('并活只看够不够：型号档、档位低了才拦，强过头的不拦', () => {
  const weak = (difficulty, model, effort, efforts = ALL) => tooWeak(difficulty, { grade: grade(model), efforts, effort });
  for (const [d, model, effort, efforts] of [['easy', 'big', 'high'], ['easy', 'small', 'max'], ['normal', 'big', 'medium'], ['hard', 'big', 'medium'], ['hard', 'mid', 'high'], ['normal', 'mid', 'low', ['low', 'high', 'max']], ['normal', 'mid', null, []]])
    assert.equal(weak(d, model, effort, efforts), null, `${d} ${model}/${effort}`);
  assert.match(weak('normal', 'small', 'high'), /快手档，至少要日常档/);
  assert.match(weak('normal', 'mid', 'low'), /档位是 low，要 medium 以上/);
  assert.match(weak('hard', 'mid', 'medium'), /档位是 medium，要 high 以上/);
  assert.equal(tooWeak('hard', { grade: null, efforts: ALL, effort: 'high' }), null);
});

test('难度高低：没填的不参与比较', () => {
  assert.deepEqual([harder('hard', 'normal'), harder('normal', 'hard'), harder('easy', 'easy'), harder(null, 'easy')], [true, false, false, false]);
});

test('配置：型号档按客户端写正则，写坏了报哪一项；旧键照收', () => {
  const read = (scheduler) => resolveConfig({ scheduler }, 'X:/home');
  assert.deepEqual(read({ modelTiers: tiers, challengeModels: { ai: { pattern: '^big', daily: 'mid' } } }).scheduler.modelTiers, tiers);
  assert.deepEqual(read({}).scheduler.modelTiers, {});
  assert.throws(() => read({ modelTiers: { ai: { hard: '(' } } }), /modelTiers\.ai\.hard 要写合法的正则/);
});

// ---- 定号 ----
const models = (list) => list.map(([model, efforts, client = 'ai']) => ({ model, efforts, grade: grade(model, client) }));
const options = judgeAccounts([{ id: 'one', client: 'ai', label: 'one', dispatch: 'auto', launcher: 'x' }, { id: 'two', client: 'other', label: 'two', dispatch: 'named', launcher: 'x' }],
  { data: 'X:/no-such-data', quota: () => ({ state: 'ok', windows: [] }) }).map((o) => ({ ...o, models: o.client === 'ai' ? models([['big', ALL], ['mid', ALL], ['small', ALL], ['new', ALL]]) : models([['plain', ['medium'], 'other']]) }));
const want = { client: 'ai', model: 'big', effort: 'high', difficulty: 'normal', chosenBy: 'main' };
const refused = (more, deps) => { try { chooseAccount(options, { ...want, ...more }, deps); } catch (e) { assert.ok(e instanceof Rejected, e.stack); return e; } return assert.fail('应当被拒'); };

test('不配就拒绝：说明为什么，附同家和别家现在能用的合适型号；配的放行', () => {
  const e = refused();
  assert.equal(e.code, 'MISFIT');
  assert.match(e.message, /big\/high 和难度不配：.*攻坚档/);
  assert.deepEqual(e.options.map((o) => [o.account, o.needsUserQuote, o.models.map((m) => modelText(m))]),
    [['one', false, ['mid[medium high xhigh max]·日常', 'new[medium high xhigh max]·没定档']], ['two', true, ['plain[medium]·日常']]]);
  assert.equal(refused({ difficulty: 'hard', effort: 'low' }).code, 'MISFIT');
  assert.equal(refused({ difficulty: 'soso' }).code, 'DIFFICULTY');
  assert.equal(chooseAccount(options, { ...want, difficulty: 'hard' }).misfit, undefined);
  assert.match(chooseAccount(options, { ...want, model: 'new' }).misfit, /new 没定档，先按日常档算/);
  assert.equal(chooseAccount(options, { ...want, difficulty: undefined }).misfit, undefined, '换号、续接不带难度，不重新判');
});

test('点名不等于放行：要带他当次的原话单次放行，只认那个型号和档位，回执里提醒', () => {
  const named = { chosenBy: 'user', userQuote: '用 big' }, permit = { model: 'big', effort: 'high', misfit: true, quote: '用 big' };
  assert.equal(refused(named).code, 'MISFIT');
  assert.equal(refused({ ...named, allowMisfit: true }).code, 'MISFIT', '没核过原话');
  const done = chooseAccount(options, { ...want, ...named, allowMisfit: true }, { permit });
  assert.match(done.misfit, /按用户当次指定用 big\/high，越过了难度校验/);
  assert.equal(done.skipAuthorization, permit, '留档');
  for (const [more, given] of [[{ chosenBy: 'main' }, permit], [{ effort: 'max' }, permit], [{}, { ...permit, misfit: undefined }]])
    assert.equal(refused({ ...named, allowMisfit: true, ...more }, { permit: given }).code, 'MISFIT');
});

test('带了 allow_misfit 但本来就配：不算越过，不留授权，回执说没用上', () => {
  const named = { ...want, difficulty: 'hard', chosenBy: 'user', userQuote: '用 big', allowMisfit: true };
  const need = (w) => permitsNeeded((permit) => chooseAccount(options, w, { permit }), w).misfit;
  assert.deepEqual([need(named), need({ ...named, difficulty: 'normal' }), need({ ...named, model: '没有' })], [false, true, false]);
  const done = chooseAccount(options, named);
  assert.equal(done.skipAuthorization, null);
  assert.match(done.misfit, /本来就配，allow_misfit 没用上，没占用那句原话/);
  assert.match(chooseAccount(options, { ...named, model: 'new' }).misfit, /没定档.*没用上/);
});
