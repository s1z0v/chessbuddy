// Keep SAN in transcripts. Expand only the text being sent to speech playback.
function spokenEnglish(text) {
  const pieces = {K:'king', Q:'queen', R:'rook', B:'bishop', N:'knight'};
  const ranks = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const ending = mark => mark === '#' ? ' checkmate' : mark === '+' ? ' check' : '';
  return String(text).replace(/\*\*|`/g, '')
    .replace(/(?<!\w)(?:\d+\.{1,3}\s*)?[O0]-[O0](-[O0])?([+#])?(?!\w)/g,
      (_, long, mark) => (long ? 'castle queenside' : 'castle kingside') + ending(mark))
    .replace(/(?<!\w)(?:\d+\.{1,3}\s*)?(?:([KQRBN])([a-h1-8]?)|([a-h])(?=x))?(x)?([a-h])([1-8])(?:=([QRBN]))?([+#])?(?!\w)/g,
      (_, piece, from, pawn, capture, file, rank, promote, mark) => {
        const subject = piece ? pieces[piece] + (from ? ' on ' + (ranks[from] || from) : '') : pawn || '';
        return subject + (capture ? ' takes ' : piece ? ' to ' : '') + file + ' ' + ranks[rank] +
          (promote ? ' promotes to ' + pieces[promote] : '') + ending(mark);
      });
}

export function spokenChess(text, language = 'ru'){
  if (language === 'en') return spokenEnglish(text);
  const pieces={K:'король',Q:'ферзь',R:'ладья',B:'слон',N:'конь',К:'конь',Ф:'ферзь',Л:'ладья',С:'слон'},files={a:'а',b:'бэ',c:'цэ',d:'дэ',e:'е',f:'эф',g:'джи',h:'аш'},ranks=['','один','два','три','четыре','пять','шесть','семь','восемь'];
  return String(text).replace(/\*\*|`/g,'')
    .replace(/(?<!\w)(?:O-O-O|0-0-0)(?!\w)/g,'длинная рокировка')
    .replace(/(?<!\w)(?:O-O|0-0)(?!\w)/g,'короткая рокировка')
    .replace(/(?<![\p{L}\p{N}])(?:\d+\.{1,3}\s*)?(Кр|[KQRBNКФЛС])?(x)?([a-h])([1-8])([+#])?(?![\p{L}\p{N}])/gu,(_,piece,capture,file,rank,check)=>[(piece==='Кр'?'король':pieces[piece])||'',capture?'берёт':'',files[file],ranks[Number(rank)],check==='#'?'мат':check==='+'?'шах':''].filter(Boolean).join(' '));
}
