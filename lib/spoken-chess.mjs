// Keep SAN in the transcript, but spell board coordinates for spoken Russian.
export function spokenChess(text){
  const pieces={K:'король',Q:'ферзь',R:'ладья',B:'слон',N:'конь',К:'конь',Ф:'ферзь',Л:'ладья',С:'слон'},files={a:'а',b:'бэ',c:'цэ',d:'дэ',e:'е',f:'эф',g:'джи',h:'аш'},ranks=['','один','два','три','четыре','пять','шесть','семь','восемь'];
  return String(text).replace(/\*\*|`/g,'')
    .replace(/(?<!\w)(?:O-O-O|0-0-0)(?!\w)/g,'длинная рокировка')
    .replace(/(?<!\w)(?:O-O|0-0)(?!\w)/g,'короткая рокировка')
    .replace(/(?<![\p{L}\p{N}])(?:\d+\.{1,3}\s*)?(Кр|[KQRBNКФЛС])?(x)?([a-h])([1-8])([+#])?(?![\p{L}\p{N}])/gu,(_,piece,capture,file,rank,check)=>[(piece==='Кр'?'король':pieces[piece])||'',capture?'берёт':'',files[file],ranks[Number(rank)],check==='#'?'мат':check==='+'?'шах':''].filter(Boolean).join(' '));
}
