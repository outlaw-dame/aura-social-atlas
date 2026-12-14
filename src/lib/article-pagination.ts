/** A failed page is not an empty terminal page. Preserve the successful
 * cursor and never dispatch the same opaque cursor repeatedly. */
type ArticlePage={next?:string;error?:unknown};
export function checkedArticlePage<T extends ArticlePage>(page:T):T{
 if(page.error)throw Error('Articles unavailable');
 return page;
}
export function articleCursorRepeated(last:ArticlePage|undefined,params:readonly unknown[]):boolean{
 return !!last?.next&&params.includes(last.next);
}
export function nextArticleCursor(last:ArticlePage,params:readonly unknown[]):string|undefined{
 return !last.error&&!articleCursorRepeated(last,params)?last.next:undefined;
}
