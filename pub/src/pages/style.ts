/**
 * Pub のページだけで使うスタイル。色や書体は、ブログと共有する /css/site.css の変数に従う。
 * ブログのビルド出力を変えないよう、ページに直接埋め込む。
 */
export const STYLE = `
.h-feed{position:relative}
.pub-rss{position:absolute;top:0;right:0;margin:0;font-size:.8rem}
.pub-rss a{color:var(--text-muted)}
main .pub-day h2{border:0;padding:0;font-size:.95rem;font-weight:700;margin:2.6rem 0 .4rem;color:var(--text-muted)}
main .pub-day:first-of-type h2{margin-top:0}
.pub-list{list-style:none;padding:0;margin:0}
.pub-list li{border-bottom:1px solid color-mix(in srgb,var(--border) 55%,transparent);padding-block:.75rem;margin:0}
.pub-entry{position:relative;padding-left:1.75rem}
.pub-entry p{margin:0}
.pub-title,.pub-text{line-height:1.65}
.pub-title{font-size:1rem;font-weight:700;margin:0}
.pub-title a{display:inline-block;color:var(--text)}
.pub-title+.pub-text{margin-top:.1rem}
.pub-mark{flex-shrink:0;width:1rem;height:1rem;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;color:var(--text-muted)}
.pub-entry>.pub-mark{position:absolute;left:0;margin-top:.35rem}
.pub-single>.pub-mark:has(+.pub-title){margin-top:.5rem}
.pub-comment{display:flex;gap:.45rem;margin-top:.3rem;color:var(--text-muted)}
.pub-comment .pub-mark{width:.9rem;height:.9rem;margin-top:.25rem}
.pub-comment .pub-text{min-width:0;font-size:.875rem;line-height:1.6}
.pub-text p+p{margin-top:.7rem}
.pub-text a{padding-block:.15rem}
.pub-photos{display:flex;flex-wrap:wrap;align-items:flex-start;gap:.4rem;margin-bottom:.4rem}
.pub-title+.pub-photos{margin-top:.4rem}
.pub-photos img{display:block;flex-shrink:0;border-radius:6px}
.pub-photos img:not([height]){max-height:15rem}
.pub-entry .pub-meta{display:flex;align-items:center;gap:.7rem;margin-top:.3rem;font-size:.8rem;color:var(--text-muted)}
.pub-side{display:flex;flex-shrink:0;align-items:center;gap:.7rem;margin-left:auto}
.pub-meta a{color:var(--text-muted)}
.pub-meta a:hover{color:var(--accent)}
.pub-favicon{display:inline-block;width:1rem;height:1rem;margin:0 .35rem 0 0;border:0;cursor:inherit;vertical-align:-.15em;border-radius:2px}
.pub-icon{display:inline-flex;padding:.3rem;margin:-.3rem}
.pub-icon svg{width:.85rem;height:.85rem;fill:currentColor}
.pub-more{display:flex;flex-wrap:wrap;gap:.2rem 1.5rem;margin:2.5rem 0 0;font-size:.9rem}
.pub-single .pub-title{font-size:1.2rem}
.pub-single .pub-photos img:not([height]){max-height:32rem}
.pub-single .pub-target,.pub-single .pub-categories{margin-top:.3rem;font-size:.8rem;color:var(--text-muted)}
.pub-target a{display:inline-block}
`
