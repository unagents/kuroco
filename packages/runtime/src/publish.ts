import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { KurocoError } from '@kuroco/contract/dist/src/internal.js'
import type { PackFile } from './tar.js'

/** 公開（退避と rename）を試みる回数の上限。別の準備（別プロセスを含む）と重なった時だけ 2 回目以降に進む。 */
const PUBLISH_ATTEMPTS = 4

/** 差し替えられる操作。試験で、別の準備の割り込みを rename の直前に挟むために使う。 */
export interface PublishOps { rename: (from: string, to: string) => void }

/**
 * stage へ書き切ってから rename で公開する。replace の時は、破損した既存の dir を退けてから置き換える。
 * valid は、置き場が今の時点で検証に通るかを返す。破損の検出から公開までの間に別の準備（別プロセスを含む）が
 * 先に置き換えていた時、その正常な物を退けずに使うために、退ける前に毎回確かめ直す。
 * rename が失敗した時（別の準備が先に公開した、公開された物を別の準備が退けた）は、置き場を見直してやり直す。
 */
export function publishPack(
  storeDir: string, files: PackFile[], dir: string, replace: boolean, valid: () => boolean,
  ops: PublishOps = { rename: renameSync },
): void {
  const tmpRoot = join(storeDir, 'tmp')
  let stage: string | undefined
  const asides: string[] = []
  /** 置き場を退ける。既に無ければ（別の準備が先に退けた）何もしない。 */
  const moveAside = (): void => {
    const aside = mkdtempSync(join(tmpRoot, 'trash-'))
    asides.push(aside)
    try { ops.rename(dir, join(aside, 'pack')) } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw e
    }
  }
  try {
    mkdirSync(tmpRoot, { recursive: true })
    stage = mkdtempSync(join(tmpRoot, 'stage-'))
    for (const f of files) {
      const p = join(stage, f.path)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, f.data, { mode: 0o644, flag: 'wx' })
    }
    mkdirSync(dirname(dir), { recursive: true })
    for (let attempt = 1; ; attempt++) {
      if (existsSync(dir)) {
        // replace でなければ、同じキーを別の準備が先に公開した。replace なら、正常な物へ置き換わっていればそれを使う
        if (!replace || valid()) return
        moveAside()
      }
      try { ops.rename(stage, dir); return } catch (e) {
        // 置き場に別の準備の物が現れた、または現れた物が直後に退けられた。上限までは置き場を見直してやり直す
        if (attempt >= PUBLISH_ATTEMPTS) throw e
      }
    }
  } catch (e) {
    throw new KurocoError('fetch', 'store_write_failed', e instanceof Error ? e.message : String(e), { cause: e })
  } finally {
    for (const d of [stage, ...asides]) {
      if (d === undefined) continue
      try { rmSync(d, { recursive: true, force: true }) } catch { /* 残った物は次の準備の掃除で消す */ }
    }
  }
}
