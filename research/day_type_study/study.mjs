import fs from "fs";
const rd=f=>JSON.parse(fs.readFileSync(`raw/${f}_5m.json`));
const by=rows=>{const m=new Map();for(const r of rows){const d=r[0].slice(0,10),min=+r[0].slice(11,13)*60+ +r[0].slice(14,16);if(min<555||min>=930)continue;if(!m.has(d))m.set(d,new Map());m.get(d).set(min,r)}return m};
const N=by(rd("nifty")),V=by(rd("vix"));
const CP=[585,615,630,660,690,720,750,780,810,840,870]; // minute at which the reading is taken (bars that ended by then)
const days=[...N.keys()].filter(d=>N.get(d).size===75).sort();
const rows=[];
for(const d of days){const b=[...N.get(d).values()],v=V.get(d);if(!v)continue;const O=b[0][1],C=b.at(-1)[4],H=Math.max(...b.map(x=>x[2])),L=Math.min(...b.map(x=>x[3]));
 for(const T of CP){const k=(T-555)/5;const past=b.slice(0,k),fut=b.slice(k);const P=past.at(-1)[4];const vb=v.get(T-5);if(!vb)continue;const vix=vb[4];const sig=P*vix/100/Math.sqrt(252);
  const h=Math.max(...past.map(x=>x[2])),l=Math.min(...past.map(x=>x[3]));const path=past.reduce((s,x,i)=>s+Math.abs(x[4]-(i?past[i-1][4]:O)),0)||1;
  const fh=Math.max(...fut.map(x=>x[2])),fl=Math.min(...fut.map(x=>x[3]));
  rows.push({d,y:+d.slice(0,4),T,P,vix,sig,mv:(P-O)/sig,rg:(h-l)/sig,eff:Math.abs(P-O)/path,body:Math.abs(P-O)/((h-l)||1),
   up:(fh-P)/sig,dn:(P-fl)/sig,ext:Math.max(fh-P,P-fl)/sig,frng:(fh-fl)/sig,rest:(C-P)/sig,
   trend:(Math.abs(C-O)>=0.6*(H-L)&&Math.abs(C-O)>=0.5*sig)?1:0, big:Math.abs(C-P)>=0.5*sig?1:0, dayR:(H-L)/sig});}}
fs.writeFileSync("rows.json",JSON.stringify(rows));
const q=(a,p)=>{const s=[...a].sort((x,y)=>x-y);const i=(s.length-1)*p;const f=Math.floor(i);return s[f]+(s[Math.min(f+1,s.length-1)]-s[f])*(i-f)};
const mean=a=>a.reduce((x,y)=>x+y,0)/a.length;const hm=T=>`${Math.floor(T/60)}:${String(T%60).padStart(2,"0")}`;
function ols(X,y,l=1e-6){const p=X[0].length,A=Array.from({length:p},()=>Array(p+1).fill(0));X.forEach((r,i)=>{for(let a=0;a<p;a++){for(let b=0;b<p;b++)A[a][b]+=r[a]*r[b];A[a][p]+=r[a]*y[i]}});for(let i=0;i<p;i++)A[i][i]+=l;return solve(A)}
function solve(A){const p=A.length;for(let i=0;i<p;i++){let m=i;for(let r=i+1;r<p;r++)if(Math.abs(A[r][i])>Math.abs(A[m][i]))m=r;[A[i],A[m]]=[A[m],A[i]];for(let r=0;r<p;r++)if(r!==i){const f=A[r][i]/A[i][i];for(let c=i;c<=p;c++)A[r][c]-=f*A[i][c]}}return A.map((r,i)=>r[p]/r[i])}
function logit(X,y){let w=Array(X[0].length).fill(0);for(let it=0;it<30;it++){const p=X.map(r=>1/(1+Math.exp(-r.reduce((s,v,j)=>s+v*w[j],0))));const n=w.length,A=Array.from({length:n},()=>Array(n+1).fill(0));X.forEach((r,i)=>{const s=p[i]*(1-p[i]);for(let a=0;a<n;a++){for(let b=0;b<n;b++)A[a][b]+=s*r[a]*r[b];A[a][n]+=(y[i]-p[i])*r[a]}});for(let i=0;i<n;i++)A[i][i]+=1e-4;w=w.map((v,i)=>v+solve(A.map(r=>[...r]))[i])}return w}
const auc=(s,y)=>{const o=s.map((v,i)=>[v,y[i]]).sort((a,b)=>a[0]-b[0]);let r=0,np=0;for(let i=0;i<o.length;){let j=i;while(j<o.length&&o[j][0]===o[i][0])j++;for(let k=i;k<j;k++)if(o[k][1]){r+=(i+j+1)/2;np++}i=j}const nn=o.length-np;return(r-np*(np+1)/2)/(np*nn)};
const dot=(w,r)=>w.reduce((s,v,i)=>s+v*r[i],0);
console.log("days",days.length,"| trend-day base rate",mean(rows.filter(r=>r.T===585).map(r=>r.trend)).toFixed(3),"by year",[2022,2023,2024,2025,2026].map(y=>mean(rows.filter(r=>r.T===585&&r.y===y).map(r=>r.trend)).toFixed(2)).join(" "));
console.log("\nA) REST-OF-DAY BAND. scale = VIX sigma × adj(range so far). walk-forward: train years<y. coverage = whole rest of day stays inside P±k");
for(const T of CP){const R=rows.filter(r=>r.T===T);const cov={v50:[],v80:[],m50:[],m80:[]},w={v:[],m:[]};
 for(const y of [2023,2024,2025,2026]){const tr=R.filter(r=>r.y<y),te=R.filter(r=>r.y===y);
  const v50=q(tr.map(r=>r.ext),.5),v80=q(tr.map(r=>r.ext),.8);
  const f=r=>[1,Math.log(r.rg)];const b=ols(tr.map(f),tr.map(r=>Math.log(Math.max(r.ext,.02))));const res=tr.map(r=>Math.log(Math.max(r.ext,.02))-dot(b,f(r)));const m50=q(res,.5),m80=q(res,.8);
  for(const r of te){const s=Math.exp(dot(b,f(r)));cov.v50.push(r.ext<=v50);cov.v80.push(r.ext<=v80);cov.m50.push(r.ext<=s*Math.exp(m50));cov.m80.push(r.ext<=s*Math.exp(m80));w.v.push(v80);w.m.push(s*Math.exp(m80))}}
 const pin=(s,k)=>mean(R.filter(r=>r.y>2022).map((r,i)=>{const z=k==="v"?w.v[i]:w.m[i];return Math.max(.8*(r.ext-z),-.2*(r.ext-z))}));
 const te=R.filter(r=>r.y>2022).sort((a,b)=>a.y-b.y);
 console.log(hm(T),"VIX-only cover50/80",mean(cov.v50.map(Number)).toFixed(3),mean(cov.v80.map(Number)).toFixed(3),"| +range cover",mean(cov.m50.map(Number)).toFixed(3),mean(cov.m80.map(Number)).toFixed(3),"| pinball80 vix",pin(0,"v").toFixed(4),"+range",pin(0,"m").toFixed(4),"| width80 in sigma",mean(w.m).toFixed(2));}
console.log("\nB) TREND DAY? AUC walk-forward (whole-day label; partly already happened) | C) rest-of-day big move AUC | D) continuation");
for(const T of CP){const R=rows.filter(r=>r.T===T);const F={full:r=>[1,Math.abs(r.mv),r.rg,r.body,r.eff],mvonly:r=>[1,Math.abs(r.mv)]};const out=[];const P={t:[],y:[],b:[],by:[],vixb:[]};
 for(const y of [2023,2024,2025,2026]){const tr=R.filter(r=>r.y<y),te=R.filter(r=>r.y===y);const w=logit(tr.map(F.full),tr.map(r=>r.trend));const wb=logit(tr.map(F.full),tr.map(r=>r.big));te.forEach(r=>{P.t.push(1/(1+Math.exp(-dot(w,F.full(r)))));P.y.push(r.trend);P.b.push(dot(wb,F.full(r)));P.by.push(r.big)})}
 const mvbig=R.filter(r=>Math.abs(r.mv)>=.5);const cont=mvbig.map(r=>Math.sign(r.mv)*r.rest);const hit=mean(cont.map(x=>+(x>0)));const m=mean(cont),se=Math.sqrt(mean(cont.map(x=>(x-m)**2))/cont.length);
 const bins=[0,.2,.35,.5,.65,1.01].slice(0,-1).map((lo,i,a)=>{const hi=[.2,.35,.5,.65,1.01][i];const ix=P.t.map((p,j)=>j).filter(j=>P.t[j]>=lo&&P.t[j]<hi);return ix.length?`${lo}-${hi}:${mean(ix.map(j=>P.y[j])).toFixed(2)}(${ix.length})`:""}).join(" ");
 console.log(hm(T),"trendAUC",auc(P.t,P.y).toFixed(3),"calib",bins,"| restbig base",mean(P.by).toFixed(2),"AUC",auc(P.b,P.by).toFixed(3),"| cont n",cont.length,"hit",hit.toFixed(3),"mean",m.toFixed(3),"t",(m/se).toFixed(2));}
console.log("\nE) continuation by year, T=10:30 and 12:00, |move|>=0.5 sigma & body>=0.6");
for(const T of [630,720,780])console.log(hm(T),[2022,2023,2024,2025,2026].map(y=>{const a=rows.filter(r=>r.T===T&&r.y===y&&Math.abs(r.mv)>=.5&&r.body>=.6).map(r=>Math.sign(r.mv)*r.rest);return `${y}: n${a.length} hit ${mean(a.map(x=>+(x>0))).toFixed(2)} mean ${mean(a).toFixed(2)}`}).join(" | "));
console.log("\nF) breakout: rest-of-day stays inside the range so far",CP.map(T=>{const R=rows.filter(r=>r.T===T);return hm(T)+" "+mean(R.map(r=>0)).toFixed(0)}).length);
