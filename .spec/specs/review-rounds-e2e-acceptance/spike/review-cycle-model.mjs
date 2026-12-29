// Throwaway model of the code-review cycle in design.md, revision 6. Production code never imports it.
// Exhaustive search: 2 reviewers, 1 replacement, 2 contents, git loss, undo, lost independence.
// Usage: node review-cycle-model.mjs <rounds> <state cap> <e2e|zero> [old-base|old-t18]
// The last argument restores one rule of revision 5, to show that the checks find its defect.
// `real` is a ghost value: the true content at the decision. No rule reads it; only the checks do.
const OLD=process.argv[5]||'';
const LIMIT=+(process.argv[2]||3), NAMES=['a','b'];
const init=()=>({st:'not-started',rounds:0,open:null,subj:null,revs:[],used:0,appr:{},find:[],fix:[],authors:0,
  world:'A',git:true,cmd:0,obs:{id:'A',cmd:0,ep:1},hist:0,confirm:null,pass:null,done:false,unav:[],lost:[]});
const cl=s=>structuredClone(s);
const curKey=s=>{let ep=s.obs.ep; if((s.git&&s.world!==s.obs.id)||s.cmd!==s.obs.cmd) ep++; return (s.git?s.world:'U')+'#'+ep;};
const save=(s,status)=>{const ch=(s.git&&s.world!==s.obs.id)||s.cmd!==s.obs.cmd; if(ch){s.obs={id:s.git?s.world:s.obs.id,cmd:s.cmd,ep:s.obs.ep+1};}
  if(s.st==='consensus'&&(OLD==='old-t18'?(ch||!status)&&s.git&&s.subj!==curKey(s):s.subj.split('#')[1]!==String(s.obs.ep))) s.st=s.rounds<LIMIT?'in-review':'escalated'; return s;};
const active=s=>s.revs.filter(r=>r.on);
const pred=s=>active(s).length>0&&active(s).every(r=>!s.lost.includes(r.n)&&s.appr[r.n]===s.subj)&&!s.find.length&&!s.fix.length;
const ZERO=process.argv[4]==='zero';const passOK=s=>ZERO||s.pass===curKey(s);
const gate=s=>(s.st==='consensus'&&s.git&&s.subj===curKey(s))||(s.st==='human-decided'&&!s.find.length&&!s.fix.length&&s.confirm===curKey(s));
const fin=s=>{if(!s.done&&passOK(s)&&gate(s)) s.done=true; return s;};
function next(s){const out=[];const add=(n,t,h=false)=>out.push([n,fin(save(t)),h]);
  // environment (not saved)
  for(const w of ['A','B']) if(w!==s.world){const t=cl(s);t.world=w;out.push(['edit '+w,t,false]);}
  {const t=cl(s);t.git=!t.git;out.push(['git '+t.git,t,false]);}
  if(s.done) return out;
  {const t=cl(s);out.push(['status',save(t,true),false]);}
  if(!ZERO){const t=cl(s);t.pass=null;save(t);t.pass=curKey(t);add('regression',t);}
  add('finish',cl(s));
  const k=curKey(s);
  // open
  if(['not-started','in-review'].includes(s.st)&&!s.open&&s.rounds<LIMIT&&s.git&&passOK(s)){
    const okResp=s.fix.every(f=>f.base!==s.world);
    if(okResp){
      if(s.fix.some(f=>f.real===s.world)) out.push(['UNCHANGED-FIX',cl(s),false]);
      for(const lose of [null,...(s.rounds?active(s).map(r=>r.n):[])]){
        const t=cl(s); if(lose&&!t.lost.includes(lose)) t.lost.push(lose);
        if(!t.revs.length) t.revs=NAMES.map(n=>({n,on:true}));
        t.fix=[]; save(t); const key=curKey(t);
        const due=active(t).filter(r=>t.find.some(f=>f.o===r.n)||t.appr[r.n]!==key||t.lost.includes(r.n));
        const run=due.filter(r=>!t.lost.includes(r.n)).map(r=>r.n);
        if(!due.length){out.push(['NO-DUE',t,false]);continue;}
        t.rounds++; t.subj=key; t.st='in-review';
        const ex=active(t).filter(r=>t.lost.includes(r.n)).map(r=>r.n);
        if(!run.length){t.unav=ex;t.st='awaiting-choice';add('open-none',t);} else {t.open={run,ex};add('open',t);}
      }}}
  if(s.open){const opts=s.open.run.map(()=>['ok','no','un']);const combos=opts.reduce((a,o)=>a.flatMap(x=>o.map(y=>[...x,y])),[[]]);
    for(const c of combos){const t=cl(s);const {run,ex}=t.open;t.open=null;t.unav=[...ex];
      run.forEach((n,i)=>{ if(c[i]==='un'){t.unav.push(n);return;} t.find=t.find.filter(f=>f.o!==n); if(c[i]==='ok') t.appr[n]=t.subj; else {delete t.appr[n]; t.find.push({o:n,base:t.subj.split('#')[0]});}});
      if(t.unav.length) t.st='awaiting-choice'; else if(pred(t)) t.st='consensus'; else t.st=t.rounds<LIMIT?'in-review':'escalated';
      add('record '+c,t);}}
  if(s.st==='awaiting-choice'){
    if(s.rounds<LIMIT){const t=cl(s);t.unav=[];t.st='in-review';add('keep',t,true);
      if(s.used<1){const u=cl(s);u.used++;const o=u.unav[0],nn='r'+u.used;u.revs.find(r=>r.n===o).on=false;u.revs.push({n:nn,on:true});u.find.forEach(f=>{if(f.o===o)f.o=nn});u.unav=[];u.st='in-review';add('replace',u,true);}}
    for(const must of [false,true]){const t=cl(s);t.revs.forEach(r=>{if(t.unav.includes(r.n))r.on=false});if(!active(t).length)continue;
      const mine=t.find.filter(f=>t.unav.includes(f.o));if(must&&mine.length&&!s.git&&OLD!=='old-base')continue;t.find=t.find.filter(f=>!t.unav.includes(f.o));if(must&&mine.length)(save(t),t.fix.push({base:t.obs.id,real:t.world}));t.unav=[];
      t.st=pred(t)?'consensus':t.rounds<LIMIT?'in-review':'escalated';add('drop',t,true);}}
  if(['not-started','in-review','awaiting-choice','consensus'].includes(s.st)){const t=cl(s);t.open=null;t.unav=[];t.st='escalated';add('stop',t,true);}
  if(s.st==='escalated') for(const must of [false,true]){const t=cl(s);t.find=[];save(t);t.st='human-decided';if(must)t.fix.push({base:t.git||OLD==='old-base'?t.obs.id:null,real:t.world});
    if(!t.fix.length){ if(!t.git&&!passOK(t)) continue; t.confirm=curKey(t);} add('decide '+must,t,true);}
  if(s.st==='human-decided'){ if(s.fix.length&&s.fix.every(f=>!s.git||f.base===null||f.base!==s.world)){const t=cl(s);
      if(s.fix.some(f=>f.real===s.world&&s.git&&f.base!==null)) out.push(['UNCHANGED-FIX',cl(s),false]);t.fix=[];add('fixed',t);}
    if(!s.fix.length&&!s.find.length&&(s.git||passOK(s))){const t=cl(s);save(t);t.confirm=curKey(t);add('confirm',t,true);}}
  return out;}
// normalize epochs so the space is finite
function norm(s){const t=cl(s);const eps=new Set([t.obs.ep]);const col=k=>{if(k)eps.add(+k.split('#')[1]);};[t.subj,t.confirm,t.pass,...Object.values(t.appr)].forEach(col);
  const m=[...eps].sort((x,y)=>x-y);const f=k=>k?k.split('#')[0]+'#'+(m.indexOf(+k.split('#')[1])+1):k;t.obs.ep=m.indexOf(t.obs.ep)+1;t.subj=f(t.subj);t.confirm=f(t.confirm);t.pass=f(t.pass);
  for(const k in t.appr)t.appr[k]=f(t.appr[k]);t.lost.sort();t.find.sort((x,y)=>(x.o+x.base).localeCompare(y.o+y.base));t.appr=Object.fromEntries(Object.entries(t.appr).sort());return t;}
const seen=new Map(),edges=[],q=[];const push=(s,p,ev)=>{const n=norm(s),k=JSON.stringify(n);if(!seen.has(k)){seen.set(k,{i:seen.size,s:n,p,ev});q.push(k);edges.push([]);}return seen.get(k).i;};
push(init(),null,null);const bad={};const note=(t,k,ev)=>{(bad[t]??=[]).push([k,ev]);};
const cap=+(process.argv[3]||400000);let h=0;
while(h<q.length&&seen.size<cap){const k=q[h++],n=seen.get(k),s=n.s;
  const nx=next(s);
  for(const [ev,t,human] of nx){
    if(ev==='NO-DUE'){note('no-due',k,ev);continue;}
    if(ev==='UNCHANGED-FIX'){note('unchanged content closes a fix with no mark',k,ev);continue;}
    if(t.st==='consensus'&&t.subj.split('#')[1]!==String(t.obs.ep))note('out-of-date consensus is stored',k,ev);
    if(t.rounds>LIMIT)note('over-limit',k,ev);
    if(['escalated','human-decided'].includes(s.st)&&t.st!==s.st&&!human)note('left without human',k,ev);
    if(s.done&&JSON.stringify([s.st,s.obs,s.subj,s.confirm])!==JSON.stringify([t.st,t.obs,t.subj,t.confirm]))note('changed after done',k,ev);
    if(ev.startsWith('git')&&s.st!==t.st)note('git changed state',k,ev);
    const j=push(t,k,ev);edges[n.i].push(ev==='git true'?-j-1:j);}}
// every state can still reach done
const N=seen.size,rev=Array.from({length:N},()=>[]);edges.forEach((e,i)=>e.forEach(j=>{if(j>=0)rev[j].push(i);}));
const all=[...seen.values()],can=new Uint8Array(N),st=[];all.forEach(x=>{if(x.s.done){can[x.i]=1;st.push(x.i);}});
while(st.length)for(const i of rev[st.pop()])if(!can[i]){can[i]=1;st.push(i);}
const stuck=all.filter(x=>!can[x.i]);
console.log({limit:LIMIT,states:N,explored:h,complete:h===q.length,doneStates:all.filter(x=>x.s.done).length,stuckIfGitNeverReturns:h===q.length?stuck.length:'n/a',mode:ZERO?'zero-e2e':'e2e',violations:Object.fromEntries(Object.entries(bad).map(([k,v])=>[k,v.length]))});
const trace=k=>{const r=[];while(k){const n=seen.get(k);if(n.ev)r.unshift(n.ev);k=n.p;}return r.join(' > ');};
for(const [t,v] of Object.entries(bad))console.log(t,'::',trace(v[0][0]),'=>',v[0][1]);
if(h===q.length&&stuck.length){const x=stuck[0];console.log('stuck ::',trace(JSON.stringify(x.s)),JSON.stringify(x.s));}
