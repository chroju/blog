const ALPHABET = '234567abcdefghijklmnopqrstuvwxyz'
/** 先頭の文字は最上位ビットが常に0になるため、使える文字が限られる */
export const TID_PATTERN = '[2-7a-j][2-7a-z]{12}'
const TID_RE = new RegExp(`^${TID_PATTERN}$`)

let lastMicros = 0

/** 作成時刻（53ビットのマイクロ秒）と乱数（10ビット）から、時系列順に並ぶ13文字の ID を作る */
export function newTid(now: number = Date.now()): string {
  // 同じミリ秒に複数作っても、同一 isolate 内では順序と一意性を保つ
  lastMicros = Math.max(lastMicros + 1, now * 1000)
  const random = crypto.getRandomValues(new Uint16Array(1))[0]! & 0x3ff
  let bits = (BigInt(lastMicros) << 10n) | BigInt(random)
  let out = ''
  for (let i = 0; i < 13; i++) {
    out = ALPHABET[Number(bits & 31n)] + out
    bits >>= 5n
  }
  return out
}

export function isTid(value: string): boolean {
  return TID_RE.test(value)
}
