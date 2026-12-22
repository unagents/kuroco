#!/usr/bin/env node
/**
 * 実ブラウザで画面を操作する一巡（模擬 CLI を設定した起動済みサーバーが相手）。
 *   node scripts/e2e-ui.mjs [--base http://127.0.0.1:17721] [--playwright <node_modules の場所>] [--shot out.png]
 *     [--source-row 1] [--agent claude] [--say-ask ask] [--say-question question] [--say-hold hold]
 * Playwright はこの repo の依存に入れていない。手元にある物の場所を --playwright で渡す。ブラウザは導入済みの Chrome を使う。
 * 模擬の発言が無い項目は SKIP と出す。
 */
import { createRequire } from 'node:module'

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const base = arg('base', 'http://127.0.0.1:17721')
const pwDir = arg('playwright')
const rowNo = Number(arg('source-row', '1'))
const agentName = arg('agent', 'claude')
const sayAsk = arg('say-ask'), sayQuestion = arg('say-question'), sayHold = arg('say-hold')
const { chromium } = pwDir ? createRequire(pwDir.replace(/\/?$/, '/'))('playwright') : await import('playwright')

const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`) }
const skip = (name, why) => console.log(`SKIP ${name} — ${why}`)

const browser = await chromium.launch({ headless: true, channel: arg('channel', 'chrome') })
const page = await browser.newPage()
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(String(e.message)))
const has = (sel, text, ms = 8000) => page.waitForFunction(([s, t]) => [...document.querySelectorAll(s)].some((e) => e.textContent.includes(t)), [sel, text], { timeout: ms }).then(() => true, () => false)
const is = (sel, text, ms = 8000) => page.waitForFunction(([s, t]) => document.querySelector(s)?.textContent === t, [sel, text], { timeout: ms }).then(() => true, () => false)
const resultCount = () => page.locator('#log .k-result').count()
const waitResults = (n, ms = 8000) => page.waitForFunction((k) => document.querySelectorAll('#log .k-result').length >= k, n, { timeout: ms }).then(() => true, () => false)
const say = async (t) => { await page.fill('#text', t); await page.click('#btnSend') }
const txt = (sel) => page.textContent(sel)
const row = `#sources tr:nth-child(${rowNo})`
let code = 0
try {
  await page.goto(base + '/')
  await page.waitForSelector(row)
  check('画面: 取得元の表が出る', (await page.locator('#sources tr').count()) >= rowNo, `行数=${await page.locator('#sources tr').count()} host=${await txt('#host')}`)

  // 取得: 不整合の表示 → 正しい取得の表示
  await page.fill(`${row} input[type=text]`, '0'.repeat(64))
  await page.click(`${row} button`)
  check('取得: 期待 SHA-256 が違うと失敗を画面に出す', await has(`${row} .err`, 'digest_mismatch'))
  await page.click(`${row} button`)
  const loaded = await has(`${row} .ok`, `取得済み agent=${agentName}`)
  const sha = loaded ? await page.locator(`${row} td:nth-child(3) code`).first().textContent() : ''
  check('取得: 取得版と SHA-256 を画面に出す', loaded && /^[0-9a-f]{64}$/.test(sha ?? ''), loaded ? `${(await txt(`${row} .ok`)).slice(0, 60)} sha=${sha.slice(0, 12)}…` : '')
  const buildCell = await txt(`${row} td:nth-child(2)`)
  check('取得: ビルド元 commit を版と別の列に出す', /[0-9a-f]{40}/.test(buildCell ?? ''), (buildCell ?? '').slice(0, 12) + '…')

  // エージェント・モデル・既定
  await page.selectOption('#agent', agentName)
  const models = await page.locator('#model option').allTextContents()
  check('選択: エージェントとモデル、既定の表示', models.length > 0 && models.some((m) => m.includes('（既定）')) && (await txt('#agentInfo')).includes('既定'), `models=${models.length} 件`)

  // 新規セッション → 送信 → 受信 → result → 継続入力
  await page.click('#btnNew')
  check('新規セッション: 入力待ちになり送信できる', (await has('#status', '入力待ち')) && !(await page.isDisabled('#btnSend')))
  await say('hello')
  check('チャット: 入力 → message 受信 → result 表示', (await waitResults(1)) && (await is('#lastResult', 'success')) && (await has('#log div', 'hello')), `log 行数=${await page.locator('#log div').count()}`)
  const sid = await txt('#sid')
  check('チャット: sessionId を表示', !!sid && sid !== '-', `sessionId あり=${!!sid && sid !== '-'}`)
  await say('second')
  check('チャット: 同じセッションへ継続入力 → 2 回目の result', (await waitResults(2)) && (await txt('#sid')) === sid)

  // 承認 / 拒否
  if (sayAsk) {
    for (const [behavior, label] of [['allow', '承認'], ['deny', '拒否']]) {
      const before = await resultCount()
      await say(sayAsk)
      const shown = await page.waitForSelector('#perms .perm', { timeout: 8000 }).then(() => true, () => false)
      check(`canUseTool: 承認要求のカードが出る（${behavior}）`, shown && (await is('#status', '承認待ち')), shown ? (await txt('#perms .perm')).slice(0, 60) : '')
      if (!shown) continue
      if (behavior === 'deny') await page.fill('#perms .perm input[placeholder^="拒否の理由"]', '画面からの拒否')
      await page.locator('#perms .perm button', { hasText: label }).click()
      const resolved = await has('#log .k-sys', `承認要求を解決: ${behavior}（user）`)
      check(`canUseTool: 画面から${label} → カードが消え解決を記録`, resolved && (await page.locator('#perms .perm').count()) === 0)
      const got = await waitResults(before + 1, 5000)
      console.log(`   （${behavior} 後の result: ${got ? await txt('#lastResult') : '5 秒以内に来ない'}）`)
    }
  } else skip('canUseTool', '--say-ask が無い')

  // 質問
  if (sayQuestion) {
    const before = await resultCount()
    await say(sayQuestion)
    const shown = await page.waitForSelector('#perms .perm input[type=radio], #perms .perm input[type=checkbox]', { timeout: 8000 }).then(() => true, () => false)
    check('canUseTool: 質問と選択肢が出る', shown, shown ? (await txt('#perms .perm')).slice(0, 80) : '')
    if (shown) {
      const opt = page.locator('#perms .perm input[type=radio], #perms .perm input[type=checkbox]').nth(1)
      const value = await opt.getAttribute('value')
      await opt.check()
      await page.locator('#perms .perm button', { hasText: '回答して承認' }).click()
      const got = await waitResults(before + 1)
      check('canUseTool: 画面で選んだ回答が実行側へ届く', got && (await has('#log div', 'answers=')) && ((await page.locator('#log div', { hasText: 'answers=' }).allTextContents()).at(-1) ?? '').replaceAll('\\', '').includes(`"${value}"`), `選択=${value} / ${((await page.locator('#log div', { hasText: 'answers=' }).allTextContents()).at(-1) ?? '').slice(0, 120)}`)
    }
  } else skip('canUseTool の質問', '--say-question が無い')

  // 中断 → 同じセッションで続行
  if (sayHold) {
    const before = await resultCount()
    await say(sayHold)
    await has('#status', '実行中')
    await page.waitForTimeout(1200)
    check('中断: 実行中は result が増えない', (await resultCount()) === before)
    await page.click('#btnAbort')
    check('中断: abort → result:interrupted を表示', (await waitResults(before + 1)) && (await is('#lastResult', 'interrupted')), `result=${await txt('#lastResult')}`)
    await say('after-abort')
    check('中断: 同じセッションで次の入力 → result:success', (await waitResults(before + 2)) && (await is('#lastResult', 'success')) && (await txt('#sid')) === sid)
  } else skip('中断', '--say-hold が無い')

  // 終了 → resume → 新規
  await page.click('#btnClose')
  check('終了: 入出力を閉じる → 終了表示、送信不可', (await is('#status', '終了')) && (await page.isDisabled('#btnSend')) && (await page.isDisabled('#btnAbort')))
  await page.click('#btnResume')
  const reopened = await has('#log .k-sys', `resume=${sid}`)
  const before = await resultCount()
  await say('again')
  check('resume: 直前の sessionId で作り直す → 同じ sessionId の result', reopened && (await waitResults(before + 1)) && (await txt('#sid')) === sid && (await is('#lastResult', 'success')))
  await page.click('#btnNew')
  // sessionId を開始直後に返す候補もあるので、「-」ではなく「直前の sessionId と違う」で照合する
  const cleared = (await is('#lastResult', '-')) && (await has('#status', '入力待ち'))
  const sidNew = await txt('#sid')
  check('新規セッション: 表示を消して作り直す', cleared && sidNew !== sid, `sessionId=${sidNew === '-' ? '未取得' : '新しい値'} result 行数=${await resultCount()}`)
  await page.click('#btnClose')
  await is('#status', '終了')
  check('画面: 未捕捉の JavaScript エラーが無い', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 200))
  if (arg('shot')) await page.screenshot({ path: arg('shot'), fullPage: true })
} catch (e) {
  console.log('ERROR', e?.stack ?? e); code = 1
} finally {
  await browser.close()
}
const ng = results.filter((r) => !r.ok).length
console.log(`\n${results.length - ng}/${results.length} passed`)
process.exit(code || (ng ? 1 : 0))
