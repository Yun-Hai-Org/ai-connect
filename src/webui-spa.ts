// ============================================================================
// AI-Connect - WebUI SPA (Single Page Application)
// Embedded HTML/CSS/JS for the management dashboard
// Requirements: 18.3, 18.4, 18.5, 18.6, 18.7, 18.8, 18.10, 18.11
// ============================================================================

export const SPA_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AI-Connect Dashboard</title>
<style>
:root{
  --bg-primary:#1a1b2e;--bg-secondary:#232440;--bg-card:#2a2b4a;
  --bg-input:#1e1f3a;--text-primary:#e8e8f0;--text-secondary:#9a9ab0;
  --text-muted:#6a6a80;--accent:#6c63ff;--accent-hover:#7b73ff;
  --green:#4caf50;--red:#f44336;--yellow:#ffc107;--gray:#666;
  --border:#3a3b5a;--sidebar-w:220px;
}
*{margin:0;padding:0;box-sizing:border-box;}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
  background:var(--bg-primary);color:var(--text-primary);display:flex;min-height:100vh;}
#sidebar{width:var(--sidebar-w);background:var(--bg-secondary);padding:20px 0;
  position:fixed;top:0;left:0;height:100vh;border-right:1px solid var(--border);
  display:flex;flex-direction:column;}
#sidebar .logo{padding:0 20px 20px;border-bottom:1px solid var(--border);
  font-size:18px;font-weight:700;color:var(--accent);}
#sidebar .logo span{color:var(--text-secondary);font-weight:400;font-size:12px;
  display:block;margin-top:4px;}
#sidebar nav{flex:1;padding:10px 0;}
#sidebar nav a{display:flex;align-items:center;padding:10px 20px;
  color:var(--text-secondary);text-decoration:none;font-size:14px;
  transition:all .2s;cursor:pointer;}
#sidebar nav a:hover{background:var(--bg-card);color:var(--text-primary);}
#sidebar nav a.active{background:var(--accent);color:#fff;border-radius:0 8px 8px 0;
  margin-right:10px;}
#sidebar nav a .icon{margin-right:10px;font-size:16px;width:20px;text-align:center;}
#main{margin-left:var(--sidebar-w);flex:1;padding:24px;min-height:100vh;}
.page{display:none;}
.page.active{display:block;}
h2{font-size:20px;margin-bottom:16px;color:var(--text-primary);}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:16px;margin-bottom:24px;}
.card{background:var(--bg-card);border-radius:10px;padding:20px;border:1px solid var(--border);}
.card .label{font-size:12px;color:var(--text-muted);text-transform:uppercase;letter-spacing:1px;}
.card .value{font-size:24px;font-weight:700;margin-top:6px;}
.card .sub{font-size:12px;color:var(--text-secondary);margin-top:4px;}
.status-dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;}
.status-dot.healthy{background:var(--green);}
.status-dot.unhealthy{background:var(--red);}
.status-dot.unknown{background:var(--gray);}
table{width:100%;border-collapse:collapse;background:var(--bg-card);border-radius:10px;overflow:hidden;border:1px solid var(--border);}
th,td{padding:10px 14px;text-align:left;font-size:13px;}
th{background:var(--bg-secondary);color:var(--text-muted);font-weight:600;text-transform:uppercase;font-size:11px;letter-spacing:.5px;}
td{border-top:1px solid var(--border);color:var(--text-secondary);}
tr:hover td{background:rgba(108,99,255,.05);}
.badge{display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;}
.badge.proxy{background:rgba(108,99,255,.2);color:var(--accent);}
.badge.direct{background:rgba(76,175,80,.2);color:var(--green);}
.badge.reject{background:rgba(244,67,54,.2);color:var(--red);}
.btn{padding:8px 16px;border:none;border-radius:6px;cursor:pointer;font-size:13px;
  font-weight:600;transition:all .2s;display:inline-flex;align-items:center;gap:6px;}
.btn-primary{background:var(--accent);color:#fff;}
.btn-primary:hover{background:var(--accent-hover);}
.btn-success{background:var(--green);color:#fff;}
.btn-success:hover{background:#45a049;}
.btn-danger{background:var(--red);color:#fff;}
.btn-danger:hover{background:#e53935;}
.btn-sm{padding:5px 10px;font-size:12px;}
.btn:disabled{opacity:.5;cursor:not-allowed;}
input,textarea,select{background:var(--bg-input);border:1px solid var(--border);
  color:var(--text-primary);padding:8px 12px;border-radius:6px;font-size:13px;
  font-family:inherit;width:100%;}
input:focus,textarea:focus,select:focus{outline:none;border-color:var(--accent);}
textarea{resize:vertical;min-height:200px;font-family:"SF Mono",Monaco,Consolas,monospace;font-size:12px;}
.form-group{margin-bottom:12px;}
.form-group label{display:block;font-size:12px;color:var(--text-muted);margin-bottom:4px;}
.form-row{display:flex;gap:12px;}
.form-row .form-group{flex:1;}
.toolbar{display:flex;gap:8px;margin-bottom:16px;align-items:center;}
.toolbar .spacer{flex:1;}
#log-container{background:var(--bg-card);border:1px solid var(--border);border-radius:10px;
  max-height:500px;overflow-y:auto;font-family:"SF Mono",Monaco,Consolas,monospace;font-size:12px;}
#log-container .log-entry{padding:6px 14px;border-bottom:1px solid var(--border);display:flex;gap:12px;}
#log-container .log-entry:last-child{border-bottom:none;}
.log-time{color:var(--text-muted);white-space:nowrap;}
.log-method{font-weight:600;width:70px;}
.log-target{flex:1;color:var(--text-primary);}
.log-status{width:40px;text-align:right;}
.log-status.s2xx{color:var(--green);}
.log-status.s4xx{color:var(--yellow);}
.log-status.s5xx{color:var(--red);}
.log-upstream{color:var(--text-muted);width:80px;text-align:right;}
.empty{text-align:center;padding:40px;color:var(--text-muted);}
.modal-overlay{position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,.6);
  display:flex;align-items:center;justify-content:center;z-index:100;}
.modal{background:var(--bg-secondary);border:1px solid var(--border);border-radius:12px;
  padding:24px;width:480px;max-width:90vw;max-height:80vh;overflow-y:auto;}
.modal h3{margin-bottom:16px;}
.modal-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;}
.toast{position:fixed;top:20px;right:20px;padding:12px 20px;border-radius:8px;
  font-size:13px;z-index:200;animation:slideIn .3s ease;}
.toast.success{background:var(--green);color:#fff;}
.toast.error{background:var(--red);color:#fff;}
@keyframes slideIn{from{transform:translateX(100%);opacity:0}to{transform:translateX(0);opacity:1}}
@media(max-width:768px){
  #sidebar{width:60px;}#sidebar .logo span,#sidebar nav a span{display:none;}
  #sidebar nav a .icon{margin:0;}#main{margin-left:60px;}
  .cards{grid-template-columns:1fr;}
}
</style>
</head>
<body>
<div id="sidebar">
  <div class="logo">AI-Connect<span>Proxy Dashboard</span></div>
  <nav>
    <a data-page="dashboard" class="active"><span class="icon">&#9673;</span><span>Dashboard</span></a>
    <a data-page="upstreams"><span class="icon">&#8645;</span><span>Upstreams</span></a>
    <a data-page="logs"><span class="icon">&#9776;</span><span>Request Logs</span></a>
    <a data-page="rules"><span class="icon">&#9881;</span><span>Routing Rules</span></a>
    <a data-page="config"><span class="icon">&#9998;</span><span>Config</span></a>
    <a data-page="stats"><span class="icon">&#9733;</span><span>Statistics</span></a>
    <a data-page="proxy"><span class="icon">&#8634;</span><span>System Proxy</span></a>
  </nav>
</div>
<div id="main">
  <div id="page-dashboard" class="page active">
    <h2>Dashboard</h2>
    <div class="cards" id="status-cards"></div>
    <h2>Upstream Status</h2>
    <div id="dash-upstreams"></div>
  </div>
  <div id="page-upstreams" class="page">
    <h2>Upstream Proxies</h2>
    <div id="upstreams-table"></div>
  </div>
  <div id="page-logs" class="page">
    <h2>Real-time Request Logs</h2>
    <div class="toolbar">
      <span id="log-status" style="color:var(--text-muted);font-size:12px;">Connecting...</span>
      <span class="spacer"></span>
      <button class="btn btn-sm btn-primary" onclick="clearLogs()">Clear</button>
    </div>
    <div id="log-container"><div class="empty">Waiting for requests...</div></div>
  </div>
  <div id="page-rules" class="page">
    <h2>Routing Rules</h2>
    <div class="toolbar">
      <button class="btn btn-primary" onclick="showAddRule()">+ Add Rule</button>
      <span class="spacer"></span>
    </div>
    <div id="rules-table"></div>
  </div>
  <div id="page-config" class="page">
    <h2>Configuration Editor</h2>
    <div class="toolbar">
      <button class="btn btn-primary" onclick="saveConfig()">Save Config</button>
      <button class="btn btn-sm btn-danger" onclick="reloadConfig()">Reload</button>
    </div>
    <textarea id="config-editor" rows="20"></textarea>
  </div>
  <div id="page-stats" class="page">
    <h2>Connection Statistics</h2>
    <div class="cards" id="stats-cards"></div>
    <h2>Per-Upstream Statistics</h2>
    <div id="stats-table"></div>
  </div>
  <div id="page-proxy" class="page">
    <h2>System Proxy Control</h2>
    <p style="color:var(--text-secondary);margin-bottom:20px;">
      Toggle macOS system proxy settings. When enabled, all system traffic routes through AI-Connect.
    </p>
    <div style="display:flex;gap:12px;">
      <button class="btn btn-success" onclick="proxyOn()" id="btn-proxy-on">Enable System Proxy</button>
      <button class="btn btn-danger" onclick="proxyOff()" id="btn-proxy-off">Disable System Proxy</button>
    </div>
    <div id="proxy-result" style="margin-top:16px;"></div>
  </div>
</div>
<div id="modal-root"></div>
<div id="toast-root"></div>
<script>
// --- Utility Functions ---
function formatBytes(b){if(b===0)return '0 B';const k=1024;const s=['B','KB','MB','GB','TB'];
  const i=Math.floor(Math.log(b)/Math.log(k));return parseFloat((b/Math.pow(k,i)).toFixed(1))+' '+s[i];}
function formatUptime(sec){if(sec<60)return sec+'s';if(sec<3600)return Math.floor(sec/60)+'m '+sec%60+'s';
  const h=Math.floor(sec/3600);const m=Math.floor((sec%3600)/60);
  if(h<24)return h+'h '+m+'m';const d=Math.floor(h/24);return d+'d '+(h%24)+'h';}
function formatTime(ts){const d=new Date(ts);return d.toLocaleTimeString();}
function toast(msg,type){const el=document.createElement('div');el.className='toast '+type;
  el.textContent=msg;document.getElementById('toast-root').appendChild(el);
  setTimeout(()=>el.remove(),3000);}
async function api(path,opts){try{const r=await fetch(path,opts);const d=await r.json();
  if(!r.ok)throw new Error(d.message||'Request failed');return d;}catch(e){throw e;}}

// --- Navigation ---
document.querySelectorAll('#sidebar nav a').forEach(a=>{
  a.addEventListener('click',()=>{
    document.querySelectorAll('#sidebar nav a').forEach(x=>x.classList.remove('active'));
    a.classList.add('active');
    document.querySelectorAll('.page').forEach(p=>p.classList.remove('active'));
    document.getElementById('page-'+a.dataset.page).classList.add('active');
    if(a.dataset.page==='logs'&&!sseConnected)connectSSE();
    if(a.dataset.page==='config')loadConfig();
    if(a.dataset.page==='rules')loadRules();
    if(a.dataset.page==='stats')loadStats();
    if(a.dataset.page==='upstreams')loadUpstreams();
  });
});

// --- Dashboard ---
async function loadDashboard(){
  try{
    const st=await api('/api/status');
    const cards=document.getElementById('status-cards');
    cards.innerHTML=
      '<div class="card"><div class="label">Status</div><div class="value" style="color:var(--green);">Running</div></div>'+
      '<div class="card"><div class="label">Uptime</div><div class="value">'+formatUptime(st.uptime)+'</div></div>'+
      '<div class="card"><div class="label">HTTP Proxy</div><div class="value">'+st.listen.http.host+':'+st.listen.http.port+'</div></div>'+
      '<div class="card"><div class="label">SOCKS5 Proxy</div><div class="value">'+st.listen.socks5.host+':'+st.listen.socks5.port+'</div></div>'+
      '<div class="card"><div class="label">Active Connections</div><div class="value">'+st.activeConnections+'</div></div>'+
      '<div class="card"><div class="label">PID</div><div class="value">'+st.pid+'</div></div>';
  }catch(e){document.getElementById('status-cards').innerHTML='<div class="card"><div class="label">Status</div><div class="value" style="color:var(--red);">Error</div><div class="sub">'+e.message+'</div></div>';}
  try{
    const ups=await api('/api/upstreams');
    const el=document.getElementById('dash-upstreams');
    if(!ups.length){el.innerHTML='<div class="empty">No upstreams configured</div>';return;}
    let h='<table><thead><tr><th>Name</th><th>URL</th><th>Protocol</th><th>Status</th><th>Last Check</th></tr></thead><tbody>';
    ups.forEach(u=>{
      h+='<tr><td>'+u.entry.name+'</td><td>'+u.entry.url+'</td><td>'+u.entry.protocol+'</td>'+
        '<td><span class="status-dot '+u.status+'"></span>'+u.status+'</td>'+
        '<td>'+(u.lastCheck?formatTime(u.lastCheck):'Never')+'</td></tr>';
    });
    h+='</tbody></table>';el.innerHTML=h;
  }catch(e){document.getElementById('dash-upstreams').innerHTML='<div class="empty">Failed to load upstreams</div>';}
}

// --- Upstreams ---
async function loadUpstreams(){
  try{
    const ups=await api('/api/upstreams');
    const el=document.getElementById('upstreams-table');
    if(!ups.length){el.innerHTML='<div class="empty">No upstreams configured</div>';return;}
    let h='<table><thead><tr><th>Name</th><th>URL</th><th>Protocol</th><th>Status</th><th>Last Check</th><th>Last Error</th></tr></thead><tbody>';
    ups.forEach(u=>{
      h+='<tr><td><strong>'+u.entry.name+'</strong></td><td style="font-family:monospace;font-size:12px;">'+u.entry.url+'</td><td>'+u.entry.protocol+'</td>'+
        '<td><span class="status-dot '+u.status+'"></span>'+u.status+'</td>'+
        '<td>'+(u.lastCheck?formatTime(u.lastCheck):'Never')+'</td>'+
        '<td style="color:var(--red);">'+(u.lastError||'-')+'</td></tr>';
    });
    h+='</tbody></table>';el.innerHTML=h;
  }catch(e){document.getElementById('upstreams-table').innerHTML='<div class="empty">Failed to load upstreams</div>';}
}

// --- SSE Logs ---
let sseConnected=false;let logEntries=[];const MAX_LOGS=200;
function connectSSE(){
  const es=new EventSource('/api/logs');
  es.onopen=()=>{sseConnected=true;document.getElementById('log-status').textContent='Connected';
    document.getElementById('log-status').style.color='var(--green)';};
  es.onmessage=(ev)=>{
    try{const d=JSON.parse(ev.data);logEntries.unshift(d);
      if(logEntries.length>MAX_LOGS)logEntries.pop();renderLogs();}catch(e){}
  };
  es.onerror=()=>{document.getElementById('log-status').textContent='Disconnected - Reconnecting...';
    document.getElementById('log-status').style.color='var(--red)';sseConnected=false;};
}
function renderLogs(){
  const c=document.getElementById('log-container');
  if(!logEntries.length){c.innerHTML='<div class="empty">Waiting for requests...</div>';return;}
  let h='';logEntries.forEach(e=>{
    const sc=e.status?((e.status<300)?'s2xx':(e.status<500)?'s4xx':'s5xx'):'';
    h+='<div class="log-entry"><span class="log-time">'+formatTime(e.timestamp)+'</span>'+
      '<span class="log-method">'+e.method+'</span>'+
      '<span class="log-target">'+e.target+'</span>'+
      '<span class="badge '+(e.action||'')+'">'+e.action+'</span>'+
      '<span class="log-upstream">'+(e.upstream||'direct')+'</span>'+
      '<span class="log-status '+sc+'">'+(e.status||'-')+'</span></div>';
  });
  c.innerHTML=h;
}
function clearLogs(){logEntries=[];renderLogs();}

// --- Rules ---
let currentRules=[];
async function loadRules(){
  try{
    currentRules=await api('/api/rules');
    renderRules();
  }catch(e){document.getElementById('rules-table').innerHTML='<div class="empty">Failed to load rules</div>';}
}
function renderRules(){
  const el=document.getElementById('rules-table');
  if(!currentRules.length){el.innerHTML='<div class="empty">No routing rules configured</div>';return;}
  let h='<table><thead><tr><th>#</th><th>Name</th><th>Match</th><th>Action</th><th>Upstream</th><th>Fallback</th><th>Actions</th></tr></thead><tbody>';
  currentRules.forEach((r,i)=>{
    h+='<tr><td>'+(i+1)+'</td><td>'+(r.name||'-')+'</td><td style="font-family:monospace;">'+r.match+'</td>'+
      '<td><span class="badge '+r.action+'">'+r.action+'</span></td>'+
      '<td>'+(r.upstream||'-')+'</td><td>'+(r.fallback?r.fallback.join(', '):'-')+'</td>'+
      '<td><button class="btn btn-sm btn-primary" onclick="editRule('+i+')">Edit</button> '+
      '<button class="btn btn-sm btn-danger" onclick="deleteRule('+i+')">Del</button></td></tr>';
  });
  h+='</tbody></table>';el.innerHTML=h;
}
function showAddRule(){showRuleModal(-1);}
function editRule(i){showRuleModal(i);}
async function deleteRule(i){
  currentRules.splice(i,1);
  try{await api('/api/rules',{method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({rules:currentRules})});toast('Rule deleted','success');renderRules();
  }catch(e){toast(e.message,'error');loadRules();}
}
function showRuleModal(idx){
  const isEdit=idx>=0;const rule=isEdit?currentRules[idx]:{name:'',match:'',action:'proxy',upstream:'',fallback:[]};
  const mr=document.getElementById('modal-root');
  mr.innerHTML='<div class="modal-overlay" onclick="if(event.target===this)closeModal()">'+
    '<div class="modal"><h3>'+(isEdit?'Edit Rule':'Add Rule')+'</h3>'+
    '<div class="form-row"><div class="form-group"><label>Name</label><input id="rf-name" value="'+(rule.name||'')+'"></div>'+
    '<div class="form-group"><label>Match Pattern</label><input id="rf-match" value="'+rule.match+'" placeholder="*.example.com or 10.0.0.0/8"></div></div>'+
    '<div class="form-row"><div class="form-group"><label>Action</label><select id="rf-action">'+
    '<option value="proxy"'+(rule.action==='proxy'?' selected':'')+'>proxy</option>'+
    '<option value="direct"'+(rule.action==='direct'?' selected':'')+'>direct</option>'+
    '<option value="reject"'+(rule.action==='reject'?' selected':'')+'>reject</option></select></div>'+
    '<div class="form-group"><label>Upstream</label><input id="rf-upstream" value="'+(rule.upstream||'')+'"></div></div>'+
    '<div class="form-group"><label>Fallback (comma-separated)</label><input id="rf-fallback" value="'+(rule.fallback?rule.fallback.join(', '):'')+'"></div>'+
    '<div class="modal-actions"><button class="btn btn-primary" onclick="saveRule('+idx+')">Save</button>'+
    '<button class="btn" style="background:var(--border);color:var(--text-primary);" onclick="closeModal()">Cancel</button></div></div></div>';
}
function closeModal(){document.getElementById('modal-root').innerHTML='';}
async function saveRule(idx){
  const r={name:document.getElementById('rf-name').value||undefined,
    match:document.getElementById('rf-match').value,
    action:document.getElementById('rf-action').value,
    upstream:document.getElementById('rf-upstream').value||undefined,
    fallback:document.getElementById('rf-fallback').value?document.getElementById('rf-fallback').value.split(',').map(s=>s.trim()).filter(Boolean):undefined};
  if(!r.match){toast('Match pattern is required','error');return;}
  if(idx>=0)currentRules[idx]=r;else currentRules.push(r);
  try{await api('/api/rules',{method:'PUT',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({rules:currentRules})});toast('Rules saved','success');closeModal();renderRules();
  }catch(e){toast(e.message,'error');}
}

// --- Config ---
async function loadConfig(){
  try{const c=await api('/api/config');
    document.getElementById('config-editor').value=JSON.stringify(c,null,2);
  }catch(e){toast('Failed to load config: '+e.message,'error');}
}
async function saveConfig(){
  try{const txt=document.getElementById('config-editor').value;
    const c=JSON.parse(txt);
    await api('/api/config',{method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({config:c})});toast('Config saved','success');
  }catch(e){toast(e.message,'error');}
}
function reloadConfig(){loadConfig();}

// --- Stats ---
async function loadStats(){
  try{
    const s=await api('/api/stats');
    const cards=document.getElementById('stats-cards');
    cards.innerHTML=
      '<div class="card"><div class="label">Total Requests</div><div class="value">'+s.totalRequests+'</div></div>'+
      '<div class="card"><div class="label">Successful</div><div class="value" style="color:var(--green);">'+s.successRequests+'</div></div>'+
      '<div class="card"><div class="label">Failed</div><div class="value" style="color:var(--red);">'+s.failedRequests+'</div></div>'+
      '<div class="card"><div class="label">Upstream Traffic</div><div class="value">'+formatBytes(s.bytesUpstream)+'</div></div>'+
      '<div class="card"><div class="label">Downstream Traffic</div><div class="value">'+formatBytes(s.bytesDownstream)+'</div></div>';
    const tbl=document.getElementById('stats-table');
    const keys=Object.keys(s.byUpstream||{});
    if(!keys.length){tbl.innerHTML='<div class="empty">No per-upstream statistics yet</div>';return;}
    let h='<table><thead><tr><th>Upstream</th><th>Total</th><th>Success</th><th>Failed</th><th>Up Traffic</th><th>Down Traffic</th></tr></thead><tbody>';
    keys.forEach(k=>{const u=s.byUpstream[k];
      h+='<tr><td><strong>'+k+'</strong></td><td>'+u.totalRequests+'</td>'+
        '<td style="color:var(--green);">'+u.successRequests+'</td>'+
        '<td style="color:var(--red);">'+u.failedRequests+'</td>'+
        '<td>'+formatBytes(u.bytesUpstream)+'</td><td>'+formatBytes(u.bytesDownstream)+'</td></tr>';
    });
    h+='</tbody></table>';tbl.innerHTML=h;
  }catch(e){document.getElementById('stats-cards').innerHTML='<div class="card"><div class="value" style="color:var(--red);">Error loading stats</div></div>';}
}

// --- System Proxy ---
async function proxyOn(){
  const btn=document.getElementById('btn-proxy-on');btn.disabled=true;
  try{const r=await api('/api/proxy/on',{method:'POST'});
    document.getElementById('proxy-result').innerHTML='<div style="color:var(--green);">'+r.message+'</div>';
    toast('System proxy enabled','success');
  }catch(e){document.getElementById('proxy-result').innerHTML='<div style="color:var(--red);">'+e.message+'</div>';
    toast(e.message,'error');}finally{btn.disabled=false;}
}
async function proxyOff(){
  const btn=document.getElementById('btn-proxy-off');btn.disabled=true;
  try{const r=await api('/api/proxy/off',{method:'POST'});
    document.getElementById('proxy-result').innerHTML='<div style="color:var(--green);">'+r.message+'</div>';
    toast('System proxy disabled','success');
  }catch(e){document.getElementById('proxy-result').innerHTML='<div style="color:var(--red);">'+e.message+'</div>';
    toast(e.message,'error');}finally{btn.disabled=false;}
}

// --- Auto-refresh ---
loadDashboard();
setInterval(()=>{
  const active=document.querySelector('#sidebar nav a.active');
  if(!active)return;
  const pg=active.dataset.page;
  if(pg==='dashboard')loadDashboard();
  else if(pg==='stats')loadStats();
  else if(pg==='upstreams')loadUpstreams();
},5000);
</script>
</body>
</html>`;
