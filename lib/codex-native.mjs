// Adapted from LiveAvatar's native Codex App Server transport (Realtime V3).
// The native client owns this service's independent OAuth store and refresh.
import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';

export const audioConfig={
  'features.apps':false,'features.plugins':false,'features.remote_plugin':false,
  'features.shell_tool':false,'features.multi_agent':false,'features.multi_agent_v2':false,
  'features.code_mode.enabled':false,'features.hooks':false,'features.memories':false,
  'features.computer_use':false,'features.image_generation':false,'features.skill_search':false,
  'features.skip_host_skill_discovery':true,'features.goals':false,'features.sleep_tool':false,
  'features.view_image':false,'features.workspace_dependencies':false,
  'features.realtime_conversation':true,web_search:'disabled',project_doc_max_bytes:0,
};
export class CodexNative extends EventEmitter {
  constructor({binary=process.env.CHESS_CODEX_BIN||'/opt/chessbuddy/codex-oauth/node_modules/.bin/codex',home=process.env.CODEX_HOME||'/var/lib/chessbuddy-voice/codex',cwd=process.env.VOICE_WORK_DIR||'/var/lib/chessbuddy-voice/empty'}={}){
    super();Object.assign(this,{binary,home,cwd});this.pending=new Map();this.sequence=0;this.toolHandlers=new Map();
  }
  async ready(){
    if(!this.starting)this.starting=this.start().catch(e=>{this.close();throw e;});
    return this.starting;
  }
  async start(){
    // Deliberately do not inherit any provider API keys or the root Codex home.
    const env={PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',HOME:this.cwd,CODEX_HOME:this.home};
    const child=this.child=spawn(this.binary,['app-server','--listen','stdio://'],{cwd:this.cwd,env,stdio:['pipe','pipe','pipe']});
    child.stderr.resume();
    const fail=()=>{if(this.child===child)this.close();};
    child.on('error',fail);child.on('exit',fail);child.stdin.on('error',fail);
    this.lines=createInterface({input:child.stdout});
    this.lines.on('line',line=>{
      if(line.length>2_000_000)return fail();
      let v;try{v=JSON.parse(line);}catch{return fail();}
      if(v.method&&v.id!=null){
        const handler=v.method==='item/tool/call'&&this.toolHandlers.get(v.params?.threadId);
        if(handler)void Promise.resolve().then(()=>handler(v.params)).then(result=>{if(this.child===child)this.send({id:v.id,result:{success:true,contentItems:[{type:'inputText',text:JSON.stringify(result)}]}});}).catch(()=>{try{if(this.child===child)this.send({id:v.id,result:{success:false,contentItems:[{type:'inputText',text:'Tool unavailable or cancelled. Do not claim an action succeeded.'}]}});}catch{}});
        else this.send({id:v.id,error:{code:-32601,message:'ChessBuddy audio tools are disabled'}});return;
      }
      if(v.id!=null){const p=this.pending.get(v.id);if(!p)return;this.pending.delete(v.id);clearTimeout(p.timer);
        if(v.error){const e=Error('Codex RPC failed: '+p.method);e.code=v.error.code;p.reject(e);}else p.resolve(v.result);
      }else if(v.method)this.emit('notification',v);
    });
    await this.rpc('initialize',{clientInfo:{name:'chessbuddy_voice',version:'1.0.0'},capabilities:{experimentalApi:true}});
    this.send({method:'initialized'});
    const {account}=await this.rpc('account/read',{refreshToken:false});
    if(account?.type!=='chatgpt')throw Error('ChessBuddy voice requires native ChatGPT OAuth');
    this.config={...audioConfig};
    const settings=await this.rpc('config/read',{includeLayers:false});
    for(const name of Object.keys(settings.config?.mcp_servers||{}))this.config[`mcp_servers.${name}.enabled`]=false;
    return {auth:'oauth',transport:'codex-native-v3',plan:account.planType};
  }
  send(value){if(!this.child?.stdin.writable)throw Error('Codex audio transport closed');this.child.stdin.write(JSON.stringify(value)+'\n');}
  rpc(method,params={},timeout=15000){return new Promise((resolve,reject)=>{
    const id=++this.sequence,timer=setTimeout(()=>{this.pending.delete(id);reject(Error('Codex RPC timeout: '+method));},timeout);
    this.pending.set(id,{resolve,reject,timer,method});
    try{this.send({id,method,params});}catch(e){clearTimeout(timer);this.pending.delete(id);reject(e);}
  });}
  async thread({instructions,dynamicTools,onTool}={}){
    await this.ready();
    const result=await this.rpc('thread/start',{model:'gpt-6-astra',approvalPolicy:'never',sandbox:'read-only',environments:[],selectedCapabilityRoots:[],ephemeral:true,allowProviderModelFallback:false,config:{...this.config,...(dynamicTools?{model_reasoning_effort:'low'}:{})},...(dynamicTools?{dynamicTools}:{}),baseInstructions:instructions||'Audio transport only. Never execute tools, delegate, change a chess board, or answer questions. The host application owns all decisions.'});
    if(result.instructionSources?.length){await this.release(result.thread.id);throw Error('Unexpected native instruction sources');}
    if(onTool)this.toolHandlers.set(result.thread.id,onTool);return result.thread.id;
  }
  async release(threadId){this.toolHandlers.delete(threadId);await this.rpc('thread/realtime/stop',{threadId},3000).catch(()=>{});await this.rpc('thread/unsubscribe',{threadId},3000).catch(()=>{});}
  close(){
    const child=this.child;this.child=null;this.lines?.close();child?.kill('SIGTERM');
    for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(Error('Codex audio transport closed'));}
    this.pending.clear();this.toolHandlers.clear();this.starting=null;if(child)this.emit('failure');
  }
}
