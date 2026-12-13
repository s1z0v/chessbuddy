import { language, tr, changeLanguage, analysisNote, sourceText } from './i18n.js';
import {VoicePCM} from './voice-pcm.js';
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
let csrf='',game=null,selected=null,flipped=false,busy=false,events=null,chatBusy=false,pc=null,stream=null,dc=null,ping=null,voiceDeadline=0,voiceStarting=false,promotion=null,voiceReady=false,voiceSession='',voiceAuth='oauth',voicePhase='off',voiceSince=0,voiceGeneration=0,voiceNetwork=Promise.resolve(),modeBusy=false,voiceAudioBlocked=false,voiceAudioResuming=false;
const pieces={p:'♟',r:'♜',n:'♞',b:'♝',q:'♛',k:'♚'},names={p:'пешка',r:'ладья',n:'конь',b:'слон',q:'ферзь',k:'король'};
let token=new URLSearchParams(location.hash.slice(1)).get('invite');history.replaceState(null,'','/chess/');
function notice(text){$('#toast').textContent=tr(text);$('#toast').hidden=false;clearTimeout(notice.timer);notice.timer=setTimeout(()=>$('#toast').hidden=true,7500);}
function report(type,error){if(!csrf)return;void fetch('/chess/api/client-event',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify({type,game:game?.id,message:error?.message||String(error||''),stack:error?.stack,standalone:matchMedia('(display-mode: standalone)').matches||navigator.standalone===true})}).catch(()=>{});}
addEventListener('error',e=>report('runtime.error',e.error||e.message));addEventListener('unhandledrejection',e=>report('runtime.rejection',e.reason));
async function api(path,body){const r=await fetch('/chess/api/'+path,{method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:body===undefined?undefined:JSON.stringify(body),credentials:'same-origin'});let data;try{data=await r.json();}catch{throw Error(tr('Не удалось связаться с сервером. Попробуй ещё раз.'));}if(!r.ok){if(r.status===401)lock();throw Error(data.error||tr('Запрос не выполнен.'));}return data;}
function lock(){$('#app').hidden=true;$('#locked').hidden=false;$('#settings').hidden=true;$('#invite-entry').hidden=!!token;$('#invite-link').disabled=!!token;events?.close();cleanupVoice();}
async function init(){try{const me=await api('me');csrf=me.csrf;$('#locked').hidden=true;$('#app').hidden=false;$('#settings').hidden=false;$('#talk').disabled=!me.voiceAvailable;$('#voice-mode').closest('label').hidden=me.voiceApiOnly;await useGame(me.game||await api('games',{}));}catch{lock();}}
function invitationToken(value){try{const url=new URL(value.trim());const t=new URLSearchParams(url.hash.slice(1)).get('invite');if(url.origin===location.origin&&url.pathname==='/chess/'&&/^[\w-]{43}$/.test(t||''))return t;}catch{}throw Error(tr('Вставь полную персональную ссылку ChessBuddy из чата.'));}
$('#login-form').onsubmit=async e=>{e.preventDefault();try{$('#redeem').disabled=true;$('#login-message').textContent='';const v=await api('login',{token:token||invitationToken($('#invite-link').value)});csrf=v.csrf;token=null;$('#invite-link').value='';await init();}catch(e){token=null;lock();$('#login-message').textContent=tr(e.message);}finally{$('#redeem').disabled=false;}};
async function useGame(g){game=g;flipped=g.color==='b';selected=null;render();events?.close();events=new EventSource(`/chess/api/games/${game.id}/events`);
  events.addEventListener('game',e=>{const v=JSON.parse(e.data);if(v.id!==game.id||v.revision<game.revision)return;game=v;selected=null;render();});
  events.addEventListener('notice',e=>notice(JSON.parse(e.data).text));
  events.addEventListener('voice',e=>{const v=JSON.parse(e.data);if((!pc&&!voiceStarting)||v.session!==voiceSession)return;const previousAuth=voiceAuth;voiceAuth=v.auth||voiceAuth;if(voiceAuth==='api-fallback'&&previousAuth!==voiceAuth)notice(v.notice||tr('Голос переключён на резервный API. Партия сохранена.'));setVoice(v.phase,v.notice);if(v.phase==='off')cleanupVoice();});
  let inputCaption='';events.addEventListener('transcript_delta',e=>{if(!pc)return;const v=JSON.parse(e.data);inputCaption+=v.text||'';$('#caption').hidden=false;$('#caption').textContent=tr('Ты')+': '+inputCaption;});
  events.addEventListener('transcript',e=>{if(!pc)return;const v=JSON.parse(e.data);if(v.role==='user')inputCaption='';if(v.text){$('#caption').hidden=false;$('#caption').textContent=(v.role==='user'?tr('Ты')+': ':'Buddy: ')+v.text;}});
  events.onerror=()=>{if(events.readyState===EventSource.CLOSED)notice(tr('Связь с доской потеряна. Обнови страницу.'));};
}
function position(){const map={};game.fen.split(' ')[0].split('/').forEach((rank,i)=>{let f=0;for(const c of rank){if(/\d/.test(c)){f+=Number(c);continue;}map['abcdefgh'[f]+(8-i)]={color:c===c.toUpperCase()?'w':'b',type:c.toLowerCase()};f++;}});return map;}
function render(){if(!game)return;const board=$('#board'),map=position(),files=flipped?'hgfedcba':'abcdefgh',ranks=flipped?[1,2,3,4,5,6,7,8]:[8,7,6,5,4,3,2,1],last=game.history.at(-1),possible=game.legal.filter(m=>m.from===selected);board.replaceChildren();
  for(const [ri,rank]of ranks.entries())for(const [fi,file]of [...files].entries()){
    const square=file+rank,p=map[square],button=document.createElement('button');button.className='square'+(('abcdefgh'.indexOf(file)+rank)%2===0?' dark':'');button.dataset.square=square;
    if(square===last?.from||square===last?.to)button.classList.add('last');if(square===selected)button.classList.add('selected');if(possible.some(m=>m.to===square))button.classList.add('possible');if(p)button.classList.add('capture');
    button.setAttribute('aria-label',`${square}${p?', '+(p.color==='w'?tr('белая '):tr('чёрная '))+tr(names[p.type]):tr(', пусто')}`);button.setAttribute('aria-pressed',String(square===selected));
    if(p){const span=document.createElement('span');span.className='piece '+p.color;span.textContent=pieces[p.type];button.append(span);}
    if(fi===0){const span=document.createElement('span');span.className='coordinate rank';span.textContent=rank;button.append(span);}if(ri===7){const span=document.createElement('span');span.className='coordinate file';span.textContent=file;button.append(span);}
    button.onclick=()=>clickSquare(square,map);board.append(button);
  }
  const status={checkmate:tr('Мат · партия завершена'),stalemate:tr('Пат · ничья'),repetition:tr('Троекратное повторение'),insufficient:tr('Недостаточно материала'),draw:tr('Ничья')};
  $('#commentary-mode').value=game.commentary||'brief';
  $('#turn').textContent=game.thinking?tr('Buddy думает…'):status[game.status]||(game.turn===game.color?(game.status==='check'?tr('Шах · твой ход'):tr('Твой ход')):tr('Ход Buddy'));$('#turn').classList.toggle('thinking',game.thinking);
  $('#partner-level').textContent=`${game.mode==='chatgpt'?'ChatGPT':game.mode==='engine'?'Stockfish':tr('Партнёр')} · ${language==='en'?'~':'около '}${game.rating}`;$('#player-color').textContent=game.color==='w'?tr('Белые фигуры'):tr('Чёрные фигуры');
  $('#undo').disabled=busy||game.thinking||!game.history.length;$('#opponent').hidden=game.over||game.turn===game.color||game.thinking;$('#pgn').href=`/chess/api/games/${game.id}/pgn`;
  const moves=$('#moves');moves.replaceChildren();if(!game.history.length)moves.textContent=tr('Начни с хода на доске или голосом.');
  game.history.forEach((m,i)=>{if(i%2===0){const n=document.createElement('i');n.textContent=`${i/2+1}.`;moves.append(n);}const span=document.createElement('span');span.textContent=m.san;moves.append(span);});moves.scrollLeft=moves.scrollWidth;
  $('#source-name').textContent=sourceText(game.source?.name)||(game.mode==='human'?tr('Maia · человеческие ходы'):game.mode==='chatgpt'?tr('ChatGPT · эксперимент'):tr('Stockfish · тренировочный'));$('#source-detail').textContent=sourceText(game.source?.detail)||(game.mode==='human'?tr('Локальная Maia выбирает ходы, похожие на человеческие.'):tr('Сложность приблизительная, рейтинг не измерен.'));
  renderChat();renderActivity();if(!modeBusy)$('#voice-mode').value=game.voiceMode||'realtime';renderVoiceRoute();
}
async function clickSquare(square,map){if(busy||game.thinking||game.over||game.turn!==game.color)return;const choices=game.legal.filter(m=>m.from===selected&&m.to===square);
  if(choices.length){let move=choices[0];if(choices.some(m=>m.promotion)){promotion=choices;$('#promotion').showModal();return;}return makeMove(move.uci);}
  selected=map[square]?.color===game.color?(selected===square?null:square):null;render();
}
async function makeMove(move){busy=true;selected=null;try{const g=await api(`games/${game.id}/move`,{move,revision:game.revision});if(g.revision>=game.revision)game=g;$('#analysis-panel').hidden=true;}catch(e){notice(e.message);game=await api(`games/${game.id}`).catch(()=>game);}finally{busy=false;render();}}
$$('[data-piece]').forEach(b=>b.onclick=()=>{const m=promotion?.find(m=>m.promotion===b.dataset.piece);$('#promotion').close();promotion=null;if(m)void makeMove(m.uci);});
$('#flip').onclick=()=>{flipped=!flipped;render();};
$('#undo').onclick=async()=>{try{busy=true;game=await api(`games/${game.id}/undo`,{revision:game.revision});$('#analysis-panel').hidden=true;}catch(e){notice(e.message);}finally{busy=false;render();}};
$('#opponent').onclick=async()=>{try{busy=true;game=await api(`games/${game.id}/opponent`,{revision:game.revision});}catch(e){notice(e.message);}finally{busy=false;render();}};
function renderChat(){const box=$('#chat');if(!game.chat?.length&&!chatBusy)return;box.replaceChildren();for(const m of game.chat||[]){const d=document.createElement('div');d.className='message '+m.role;const who=document.createElement('span');who.className='who';who.textContent=m.role==='user'?tr('Ты'):m.delivery==='interrupted'?tr('Buddy · прервано'):'Buddy';d.append(who,document.createTextNode(m.text));box.append(d);}if(chatBusy){const p=document.createElement('p');p.className='message pending';p.textContent=tr('Обдумываю…');box.append(p);}box.scrollTop=box.scrollHeight;}
async function ask(text){if(chatBusy||!text.trim())return;chatBusy=true;$('#send').disabled=true;renderChat();try{await api(`games/${game.id}/chat`,{text,language});game=await api(`games/${game.id}`);}catch(e){notice(e.message);}finally{chatBusy=false;$('#send').disabled=false;renderChat();}}
$('#chat-form').onsubmit=e=>{e.preventDefault();const q=$('#question');const text=q.value;q.value='';void ask(text);};$('#question').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();$('#chat-form').requestSubmit();}};$$('[data-question]').forEach(b=>b.onclick=()=>ask(b.dataset.question));
$('#analysis').onclick=async()=>{try{$('#analysis').disabled=true;const v=await api(`games/${game.id}/analysis`,{});if(v.revision!==game.revision)return notice(tr('Доска изменилась. Запроси варианты ещё раз.'));const panel=$('#analysis-panel');panel.replaceChildren();for(const line of v.engine.lines){const d=document.createElement('div');d.className='analysis-line';const score=document.createElement('strong');const value=line.cp!==null?line.cp/100:null;score.textContent=line.mate!==null?`M${line.mate}`:`${value>=0?'+':''}${value.toFixed(2)}`;d.append(score,document.createTextNode(line.san.join(' ')));panel.append(d);}const p=document.createElement('p');p.className='analysis-foot';p.dataset.side=game.turn;p.dataset.sample=v.human.sample||0;p.textContent=analysisNote(p.dataset);panel.append(p);panel.hidden=false;}catch(e){notice(e.message);}finally{$('#analysis').disabled=false;}};
$('#settings').onclick=()=>{if(game){const f=$('#new-game-form');f.elements.color.value=game.color;f.elements.rating.value=game.rating;f.elements.mode.value=game.mode;}$('#new-game').showModal();};$('#cancel-game').onclick=()=>$('#new-game').close();
$('#new-game-form').onsubmit=async e=>{e.preventDefault();const f=new FormData(e.target);try{await stopVoice();const g=await api('games',{mode:f.get('mode'),rating:Number(f.get('rating')),color:f.get('color')});$('#new-game').close();$('#analysis-panel').hidden=true;$('#chat').replaceChildren();await useGame(g);}catch(e){notice(e.message);}};
$('#logout').onclick=async()=>{try{await stopVoice();await api('logout',{});$('#new-game').close();lock();}catch(e){notice(e.message);}};
function renderVoiceRoute(){$('#voice-route-note').textContent=$('#voice-mode').closest('label').hidden?tr('Голос и разбор через OpenAI API.'):voiceAuth==='api-fallback'?tr('Резерв · базовый режим. Голос через платный API; решения — Astra через OAuth.'):game?.voiceMode==='realtime'?tr('Realtime · OAuth. Шахматные инструменты — через Codex/Astra.'):tr('Базовый · Astra; голос OAuth с резервом через API.');}
function renderActivity(){
  if(pc&&voiceAudioBlocked){$('#activity').textContent=tr('Звук приостановлен');$('#activity-detail').textContent=tr('Нажми «Включить звук» — разговор и партия сохранены.');return;}
  const labels={connecting:tr('Соединяемся'),listening:tr('Слушаю'),thinking:tr('Думаю'),checking:tr('Проверяю позицию'),choosing:tr('Подбираю ход'),preparing:tr('Готовлю звук'),speaking:tr('Говорю'),muted:tr('Микрофон выключен'),disconnected:tr('Связь прервалась')};
  const elapsed=Math.floor((Date.now()-voiceSince)/1000),waiting=['connecting','thinking','checking','choosing','preparing'].includes(voicePhase);
  $('#activity').textContent=labels[voicePhase]||(game?.over?tr('Партия завершена'):game?.turn===game?.color?tr('Твой ход'):tr('Мой ход'));
  $('#activity-detail').textContent=waiting&&elapsed>0? (language==='en'?elapsed+'s elapsed':'Прошло '+elapsed+' с'):voicePhase==='muted'?tr('Разговор сохранён — включи микрофон'):voicePhase==='disconnected'?tr('Партия сохранена — восстанови звук'):tr('Можно думать вслух.');
}
setInterval(renderActivity,1000);
function setVoice(phase,note){
  renderVoiceRoute();
  const muted=pc&&stream?.getAudioTracks()[0]?.enabled===false;
  if(muted&&phase==='listening')phase='muted';
  if(phase!==voicePhase){voicePhase=phase;voiceSince=Date.now();}renderActivity();
  const on=!!pc||voiceStarting;
  $('#talk').classList.toggle('on',on);$('#talk span').textContent=voiceAudioBlocked?(voiceAudioResuming?tr('Включаю звук…'):tr('Включить звук')):voiceStarting?tr('Подключаю…'):on?(muted?tr('Включить микрофон'):tr('Выключить микрофон')):tr('Начать разговор');
  $('#talk').setAttribute('aria-pressed',String(on&&!muted&&!voiceAudioBlocked));$('#voice-orb').classList.toggle('active',on&&!muted&&!voiceAudioBlocked&&phase!=='disconnected');
  $('#voice-title').textContent=voiceAudioBlocked?tr('Звук приостановлен'):on?(muted?tr('Микрофон выключен'):tr('Разговор включён')):tr('Поговорим?');
  $('#voice-status').textContent=voiceAudioBlocked?tr('Нажми «Включить звук», чтобы продолжить разговор'):tr(note)||(on?(voiceAuth==='api-fallback'?tr('Резервный голос · можно перебивать'):tr('Можно перебивать и думать вслух')):tr('Нажми и говори в своём темпе'));
  $('#replay-audio').hidden=!on;$('#end-conversation').hidden=!on;
}
function toggleMicrophone(){const track=stream?.getAudioTracks()[0];if(!track)return;track.enabled=!track.enabled;pc?.report({type:'microphone',enabled:track.enabled});setVoice(track.enabled?'listening':'muted');}
async function resumeAudio(){
  const connection=pc,generation=voiceGeneration;if(!connection||voiceAudioResuming)return;
  const current=()=>pc===connection&&voiceGeneration===generation;
  voiceAudioResuming=true;setVoice(voicePhase);
  try{const running=await connection.resume();if(current()&&!running)notice(tr('Звук пока приостановлен. Нажми «Включить звук» ещё раз.'));}
  catch{if(current())notice(tr('Не удалось включить звук. Попробуй ещё раз.'));}
  finally{if(current()){voiceAudioResuming=false;setVoice(voicePhase);}}
}

function cleanupVoice(){voiceGeneration++;clearInterval(ping);ping=null;stream?.getTracks().forEach(t=>t.stop());stream=null;const old=pc;pc=null;old?.close();voiceSession='';voiceAuth='oauth';dc=null;$('#audio').srcObject=null;$('#enable-audio').hidden=true;$('#caption').hidden=true;voiceReady=false;voiceStarting=false;voiceAudioBlocked=false;voiceAudioResuming=false;$('#talk').disabled=modeBusy;setVoice('off');}
function voiceRequest(fn){const pending=voiceNetwork.then(fn);voiceNetwork=pending.catch(()=>{});return pending;}
async function stopVoice(){const had=pc||voiceStarting,id=game?.id;cleanupVoice();if(had&&id)await voiceRequest(()=>api(`games/${id}/voice-stop`,{})).catch(()=>{});}
async function startVoice(options={}){
  if(pc&&voiceAudioBlocked)return resumeAudio();if(pc&&voiceReady)return toggleMicrophone();if(voiceStarting||modeBusy)return;
  const attempt=++voiceGeneration,id=game.id;voiceStarting=true;$('#talk').disabled=true;setVoice('connecting');
  let connection;const current=()=>voiceGeneration===attempt&&pc===connection&&game?.id===id;
  try{
    if(!navigator.mediaDevices?.getUserMedia)throw Error(tr('Открой страницу в Safari или Chrome по HTTPS.'));
    connection=new VoicePCM({onReady:()=>{if(!current())return;voiceReady=true;voiceStarting=false;$('#talk').disabled=false;setVoice('listening');report('voice.connected');},onClose:()=>{if(current()){void stopVoice();setVoice('disconnected',tr('Партия и разговор сохранены. Открой управление и восстанови звук.'));}},onBlocked:()=>{if(!current())return;if(!voiceAudioBlocked)report('voice.playback_suspended');voiceAudioBlocked=true;$('#enable-audio').hidden=false;$('#talk').disabled=modeBusy;setVoice(voicePhase);},onResumed:({droppedAudio})=>{if(!current())return;voiceAudioBlocked=false;$('#enable-audio').hidden=true;$('#talk').disabled=voiceStarting||modeBusy;setVoice(voicePhase);report('voice.playback_resumed');if(droppedAudio)notice(tr('Часть ответа не прозвучала. Сохранённый ответ можно повторить в управлении разговором.'));}});pc=connection;
    const captured=await connection.capture();if(!current()){captured.getTracks().forEach(t=>t.stop());connection.close();return;}stream=captured;
    const result=await voiceRequest(async()=>{
      if(!current())return;
      if(options.reset){await api(`games/${id}/voice-reset`,{});if(!current())return;}
      const value=await api(`games/${id}/voice`,{language});
      if(!current()){await api(`games/${id}/voice-stop`,{});return;}return value;
    });
    if(!result||!current())return;
    voiceDeadline=result.deadline;voiceSession=result.id;voiceAuth=result.auth||'oauth';if(voiceAuth==='api-fallback')notice(tr('Голос подключён через резервный API.'));connection.connect(id);
    ping=setInterval(async()=>{if(!current())return;try{const v=await api(`games/${id}/voice-ping`,{});if(current()&&(!v.active||Date.now()>voiceDeadline)){cleanupVoice();notice(tr('Голосовой сеанс завершён. Можно начать новый.'));}}catch{if(current())cleanupVoice();}},10000);
    setTimeout(()=>{if(current()&&!voiceReady){void stopVoice();notice(tr('Не удалось установить аудиосвязь. Попробуй ещё раз.'));}},20000);
  }catch(e){if(!current()){connection?.close();return;}report('voice.start_failed',e);await stopVoice();notice(e.name==='NotAllowedError'?tr('Разреши доступ к микрофону в настройках этого сайта.'):e.message);}
}
$('#talk').onclick=()=>startVoice();
$('#commentary-mode').onchange=async e=>{try{game=await api(`games/${game.id}/settings`,{commentary:e.target.value});}catch(error){notice(error.message);}render();};
$('#reset-audio').onclick=async()=>{const button=$('#reset-audio');button.disabled=true;try{await stopVoice();await startVoice({reset:true});if(pc)notice(tr('Подключаю звук. Партия и разговор сохранены.'));}catch(e){notice(e.message);}finally{button.disabled=false;}};
$('#replay-audio').onclick=async()=>{try{await api(`games/${game.id}/voice-replay`,{});}catch(e){notice(e.message);}};
$('#end-conversation').onclick=()=>stopVoice();
$('#voice-mode').onchange=async e=>{
  if(modeBusy)return;const mode=e.target.value,active=!!pc||voiceStarting,id=game.id;modeBusy=true;e.target.disabled=true;$('#talk').disabled=true;
  try{await stopVoice();const generation=voiceGeneration;const updated=await voiceRequest(()=>api(`games/${id}/settings`,{voiceMode:mode}));if(game?.id!==id)return;game=updated;modeBusy=false;render();if(active&&generation===voiceGeneration)await startVoice();}
  catch(error){notice(error.message);e.target.value=game.voiceMode||'realtime';}
  finally{modeBusy=false;e.target.disabled=false;$('#talk').disabled=voiceStarting;}
};
$('#mute').onclick=()=>{const t=stream?.getAudioTracks()[0];if(!t)return;t.enabled=!t.enabled;$('#mute').textContent=t.enabled?tr('Выключить микрофон'):tr('Включить микрофон');setVoice(t.enabled?'listening':'muted');};$('#enable-audio').onclick=()=>resumeAudio();
addEventListener('pagehide',()=>{if(pc&&game){fetch(`/chess/api/games/${game.id}/voice-stop`,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:'{}',keepalive:true});cleanupVoice();}});
new ResizeObserver(()=>{document.documentElement.style.setProperty('--voice-dock-height',document.querySelector('.voice-dock').getBoundingClientRect().height+'px');}).observe(document.querySelector('.voice-dock'));
const languageControl = $('#language');
languageControl.value = language;
languageControl.onchange = async () => {
  const active = !!pc || voiceStarting;
  languageControl.disabled = true;
  try {
    changeLanguage(languageControl.value);
    if (active) await stopVoice();
    $('#toast').hidden = true;
    $('#login-message').textContent = '';
    const foot = $('.analysis-foot');
    if (foot) foot.textContent = analysisNote(foot.dataset);
    render();
    setVoice(active ? 'off' : voicePhase);
    if (active && game && !$('#app').hidden) await startVoice();
  } finally {
    languageControl.disabled = false;
  }
};
await init();
