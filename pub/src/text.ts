/**
 * 入力の文字列を保存できる形にする。HTML のエスケープは出力側の責務なので行わない。
 * 制御文字は RSS（XML）に含められず、フィード全体を壊すため取り除く。
 */
export function cleanText(value: string): string {
  return value
    .toWellFormed()
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/g, '')
}

/** タイトルなど1行の文字列 */
export function cleanLine(value: string): string {
  return cleanText(value).replace(/\s+/g, ' ').trim()
}
