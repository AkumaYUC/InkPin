<script lang="ts">
 import { onMount } from 'svelte';
 import { invoke } from '@tauri-apps/api/core';
 import { listen } from '@tauri-apps/api/event';
 import { flushNoteSave, loadNotes, noteOperation, type NotesFile, type PinNote } from '$lib/notesStore';
 import { findNoteWindow } from '$lib/noteWindows';
 import { requestWindowVisibility } from '$lib/windowVisibility';
 import { clientGuides, mcpServersJson, setupPrompt, type ClientId, type McpPaths } from '$lib/mcpSetup';
 type Entry = NonNullable<NotesFile['history']>[number];
 type Proposal={reviewId:string;id:string;client:string;expectedRevision:number;patch:{title?:string;content?:string}};
 let settings=$state({enabled:false,write:false,scope:'selected',noteIds:[] as string[],tags:[] as string[],connectionFile:'',lastConnectedAt:null as number|null,lastClient:'',pending:null as Proposal|null,listening:false});
 let history=$state<Entry[]>([]);let notes=$state<Record<string,PinNote>>({});let status=$state('');let busy=$state(false);
 const opLabel:Record<string,string>={create:'新建',save:'修改',archive:'归档',trash:'移到回收站',restore:'恢复',undo:'恢复前的版本',reminder:'提醒',appearance:'外观'};
 async function refresh(){
   try{
      const next=await invoke<typeof settings>('integration_status');
      settings={...next,noteIds:next.noteIds??[],tags:next.tags??[]};
     const file=await loadNotes(); notes=file.notes;
     // Agent changes, plus the version saved right before each restore so that one is visible too.
     history=(file.history??[]).filter(h=>h.source==='agent'||h.op==='undo').reverse();
   }catch(e){status=String(e);}
 }
 // Polls only while this view is shown and the window is visible.
 onMount(()=>{
   void refresh();void loadSetup();
   const timer=setInterval(()=>{if(document.visibilityState==='visible')void refresh();},5000);
   // A review request shows up right away instead of on the next poll.
   const pending=listen('integration-pending',()=>void refresh());
   // Re-check clients when coming back, e.g. after an agent finished configuring them.
   const back=()=>{if(document.visibilityState==='visible')void loadSetup();};
   document.addEventListener('visibilitychange',back);window.addEventListener('focus',back);
   return()=>{clearInterval(timer);void pending.then(stop=>stop());document.removeEventListener('visibilitychange',back);window.removeEventListener('focus',back);};
 });
 type Setup={connectionFile:string;scriptFile:string|null;nodePath:string;translocated:boolean;clients:{id:ClientId;installed:boolean;configured:boolean}[]};
 let setup=$state<Setup|null>(null);let openClient=$state<ClientId|''>('');
 const windows=typeof navigator!=='undefined'&&/Win/.test(navigator.platform);
 const paths=$derived<McpPaths|null>(setup?.scriptFile?{node:setup.nodePath,script:setup.scriptFile,connection:setup.connectionFile,windows}:null);
 const guides=$derived(paths?clientGuides(paths):[]);
 async function loadSetup(){try{setup=await invoke<Setup>('integration_setup');}catch(e){status=`无法读取接入信息：${e}`;}}
 function clientState(id:ClientId){const c=setup?.clients.find(x=>x.id===id);return c?.configured?'已接入':c?.installed?'已安装':'未检测到';}
 async function copy(text:string,done:string){
   try{await navigator.clipboard.writeText(text);status=done;}catch{status='复制失败，请手动选中复制';}
 }
 const active=$derived(Object.values(notes).filter(n=>n.lifecycle==='active'));
 const availableTags=$derived([...new Set([...settings.tags,...active.flatMap(n=>n.tags??[])])].sort());
 async function save(){busy=true;try{const {enabled,write,scope,noteIds,tags}=settings;await invoke('integration_configure',{enabled,write,scope,noteIds,tags});status='设置已保存';}catch(e){status=`未保存：${e}`;}finally{await refresh();busy=false;}}
 async function review(reviewId:string,accept:boolean){busy=true;try{await invoke('integration_review',{reviewId,accept});status=accept?'已应用覆盖，可在修改记录中撤销':'已拒绝覆盖';}catch(e){status=String(e);}finally{await refresh();busy=false;}}
 /** The newest change to a note that nothing has changed since can simply be undone. */
 function isLatest(item:Entry){
   const current=notes[item.note.id];
   const newest=history.find(h=>h.note.id===item.note.id);
    return item.source==='agent'&&newest===item&&current?.revision===(item.note.revision??0)+(item.op==='create'?0:1);
 }
 async function restore(item:Entry){
   const id=item.note.id; const current=notes[id];
   if(!isLatest(item)){
     const later=current?Math.max(0,current.revision-(item.note.revision??0)-1):0;
     const message=`恢复「${item.note.title||'未命名便签'}」到 ${new Date(item.at).toLocaleString()} 之前的版本？\n\n`+
       `· 当前内容会被替换${later?`，此后的 ${later} 次修改也会被覆盖`:''}。\n· 替换前的当前版本会先保存为一条“恢复前的版本”记录，可以再恢复回来。\n`+
       (current?.placement==='desktop'?'· 桌面便签会收回中心。':'');
     if(!window.confirm(message))return;
   }
   busy=true;
   try{
     // Save every open draft of this note first; a failed save stops the restore.
     await flushNoteSave(id);
     const win=await findNoteWindow(id); if(win)await requestWindowVisibility(win.label,false);
     const fresh=(await loadNotes()).notes[id]; if(!fresh)throw new Error('便签已不存在');
     await noteOperation(fresh,'undo',{historyId:item.at});
     if(win)await win.destroy().catch(()=>{});
     status=isLatest(item)?'已撤销这次修改，便签位于中心':'已恢复到所选版本；替换前的版本保留在下方列表';
     await refresh();
   }catch(e){status=`未恢复：${e}`;}
   finally{busy=false;}
 }
</script>
<section>
  <label class="row"><span>启用本地 MCP</span><input type="checkbox" role="switch" disabled={busy} bind:checked={settings.enabled} onchange={save}/></label>
  <label class="row"><span>允许客户端修改便签</span><input type="checkbox" role="switch" disabled={!settings.enabled||busy} bind:checked={settings.write} onchange={save}/></label>
  <label class="row"><span>读写范围</span><select disabled={busy} bind:value={settings.scope} onchange={save}><option value="selected">指定便签或标签</option><option value="active">所有普通便签</option><option value="all">全部（含归档与回收站）</option></select></label>
  {#if settings.scope==='selected'}
    <fieldset disabled={busy}><legend>允许访问的普通便签</legend>
      {#each active as note(note.id)}<label><input type="checkbox" value={note.id} bind:group={settings.noteIds} onchange={save}/> {note.title||'未命名便签'}</label>{/each}
    </fieldset>
    <fieldset disabled={busy}><legend>允许访问带有这些标签的普通便签</legend>
      {#each availableTags as tag(tag)}<label><input type="checkbox" value={tag} bind:group={settings.tags} onchange={save}/> {tag}</label>{:else}<small>暂无标签</small>{/each}
    </fieldset>
  {/if}
 <p class="state" class:on={settings.enabled&&settings.listening}><i></i>{settings.enabled&&settings.listening?'本机连接已就绪':'集成已关闭'}{settings.lastConnectedAt?` · 最近连接 ${new Date(settings.lastConnectedAt).toLocaleString()}`:''}</p>
  {#if settings.lastConnectedAt}<small>最近客户端（自报）：{settings.lastClient||'未知客户端'}</small>{/if}
  {#if settings.pending}
    {@const p=settings.pending}
    {@const n=notes[p.id]}
    <h3>待确认的覆盖</h3><p>{p.client||'未知客户端'} · {n?.title||'未命名便签'} · 版本 {p.expectedRevision}</p>
    {#each ['title','content'] as key}
      {#if p.patch[key as keyof Proposal['patch']]!==undefined}
        <small>当前{key==='title'?'标题':'正文'}</small><pre>{n?.[key as 'title'|'content']}</pre>
        <small>拟替换为</small><pre>{p.patch[key as keyof Proposal['patch']]||'（空）'}</pre>
      {/if}
    {/each}
    {#if n?.revision!==p.expectedRevision}<p>便签版本已变化，请拒绝此请求后重新读取。</p>{/if}
    <button disabled={busy||n?.revision!==p.expectedRevision} onclick={()=>review(p.reviewId,true)}>确认覆盖</button>
    <button disabled={busy} onclick={()=>review(p.reviewId,false)}>拒绝</button>
  {/if}
  <h3>接入 AI 客户端</h3>
 <p>复制提示词，发给任意一个 agent（如 Claude Code、Codex）。它会检查本机装了哪些客户端，只给装了的逐个配好，最后列出还需要你手动做的事。路径已自动填入。</p>
 {#if setup?.translocated}<p class="warn">驻墨正从临时位置运行（下载目录或磁盘映像）。请先把它拖进“应用程序”文件夹并重新打开，否则写进配置的路径之后会失效。</p>{/if}
 {#if setup&&!setup.scriptFile}<p class="warn">没有找到内置的 MCP 脚本，请重新安装驻墨。</p>{/if}
 {#if paths&&!/[\\/]/.test(paths.node)}<p class="warn">没找到 Node.js（需要 18 或更新版本）。提示词会让 agent 先找到它；没装的话请先安装。</p>{/if}
 <div class="copy-actions">
   <button type="button" class="copy-button" disabled={!paths} onclick={() => paths&&void copy(setupPrompt(paths),'已复制接入提示词，粘贴给任意 agent 即可')}>复制接入提示词</button>
   <button type="button" class="copy-button secondary" disabled={!paths} onclick={() => paths&&void copy(mcpServersJson(paths),'已复制通用 mcpServers 配置')}>复制通用 JSON</button>
 </div>
 <div class="clients">
   {#each guides as g(g.id)}
     {@const state=clientState(g.id)}
     <div class="client" class:open={openClient===g.id}>
       <button type="button" class="client-head" aria-expanded={openClient===g.id} onclick={()=>openClient=openClient===g.id?'':g.id}>
         <span>{g.name}</span><small class="badge" class:on={state==='已接入'} class:seen={state==='已安装'}>{state}</small>
       </button>
       {#if openClient===g.id}
         <div class="client-body">
           <small>{g.kind==='command'?'在终端运行':'合并进'} · {g.where}{g.after?` · 之后${g.after}`:''}</small>
           <pre>{g.snippet}</pre>
           <button type="button" onclick={()=>void copy(g.snippet,`已复制 ${g.name} 的${g.kind==='command'?'命令':'配置'}`)}>复制</button>
         </div>
       {/if}
     </div>
   {/each}
 </div>
 <p>配好后保持驻墨运行（可收进托盘），在 agent 里直接用自然语言说，比如“把刚才的结论记到驻墨”“搜一下驻墨里关于报销的便签”“明早 9 点提醒我看这张便签”。</p>
 <code>{settings.connectionFile}</code>
 <p>客户端可用标签和颜色新建便签，也可直接放到桌面。修改需要当前版本，便签有未保存的草稿时不能写入。最多保留 100 条可恢复记录。</p>
 <h3>客户端修改记录</h3>
 {#each history as item(item.at)}
   {@const latest=isLatest(item)}
    <div class="change"><span>{item.note.title||'未命名便签'}<small>{new Date(item.at).toLocaleString()} · {item.source==='agent'?`${item.client||'未知客户端'} · `:''}{opLabel[item.op]??item.op}</small></span>
     <button disabled={busy} title={latest?'撤销 agent 的这次修改':'用这次修改之前的版本替换当前内容'} onclick={()=>restore(item)}>{latest?'撤销这次修改':'恢复到此前版本'}</button></div>
 {:else}<p>暂无修改</p>{/each}
 <p role="status">{status}</p>
</section>
<style>
 fieldset{border:0;margin:10px 0;padding:0;max-height:12rem;overflow:auto}fieldset label{display:block;font-size:12px;overflow-wrap:anywhere}legend{font-size:12px;color:var(--muted)}
 h3{font-size:13px;font-weight:600;margin:24px 0 6px;color:var(--text-strong)}
 .row{display:flex;align-items:center;justify-content:space-between;padding:12px 0;border-bottom:1px solid var(--hairline);font-size:13px}
 p,small{font-size:12px;color:var(--muted)}code{font-size:11px;overflow-wrap:anywhere;color:var(--text)}
 .state{display:flex;align-items:center;gap:6px}.state i{width:7px;height:7px;background:var(--subtle)}.state.on i{background:var(--accent)}
 select{font:inherit;font-size:12px;border:1px solid var(--border);border-radius:var(--px-radius);padding:4px 6px;background:var(--surface-raised);color:var(--text)}
 button{font:inherit;font-size:12px;border:0;border-radius:var(--radius-sm);padding:5px 9px;background:transparent;color:var(--accent);cursor:pointer;transition:background var(--motion-fast),transform var(--motion-fast);flex:0 0 auto}
 button:hover{background:var(--accent-soft)}button:active{transform:scale(.97)}button:disabled{opacity:.5;cursor:wait}
 .change{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px solid var(--hairline);font-size:13px}small{display:block}
 .copy-actions{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 4px}
 .copy-button{background:var(--px-selected);color:var(--accent);border-radius:var(--px-radius);padding:6px 11px;font-weight:500;box-shadow:inset 0 0 0 1px var(--border),var(--px-shadow)}
 .copy-button:hover{background:var(--accent-soft-strong)}
 .copy-button.secondary{background:var(--surface-raised);color:var(--text)}
 .copy-button.secondary:hover{background:var(--hover-strong)}
 .warn{color:var(--text);background:var(--accent-soft);border-radius:var(--radius-sm);padding:6px 9px}
 .clients{margin:8px 0 10px;border-top:1px solid var(--hairline)}
 .client{border-bottom:1px solid var(--hairline)}
 .client-head{display:flex;width:100%;align-items:center;justify-content:space-between;padding:9px 2px;color:var(--text);font-size:13px;border-radius:0}
 .client-head:hover{background:var(--hover)}
 .badge{display:inline;font-size:11px;color:var(--subtle)}.badge.seen{color:var(--muted)}.badge.on{color:var(--accent)}
 .client-body{padding:0 2px 10px;display:grid;gap:6px;justify-items:start}
 pre{margin:0;width:100%;box-sizing:border-box;font-size:11px;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--surface-raised);border:1px solid var(--border);border-radius:var(--radius-sm);padding:8px;color:var(--text);user-select:text}
</style>
