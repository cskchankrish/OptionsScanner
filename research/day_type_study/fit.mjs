import fs from "fs";
const src=fs.readFileSync("study.mjs","utf8");const pick=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b));
const lib=new Function(pick("const q=","const mean=")+pick("function ols","const auc=")+pick("const auc=","const dot=")+pick("const dot=","console.log(\"days\"")+";return {q,ols,logit,auc,dot}")();
const {q,ols,logit,auc,dot}=lib;const rows=JSON.parse(fs.readFileSync("rows.json"));const out=[];
for(const T of [...new Set(rows.map(r=>r.T))]){const R=rows.filter(r=>r.T===T);
 const f=r=>[1,Math.log(Math.max(r.rg,.05))],g=r=>[1,Math.abs(r.mv),r.rg,r.body];const Y=r=>Math.log(Math.max(r.ext,.02));
 const s=[],y=[],c5=[],c8=[];const hi=[],lo=[];
 for(const yr of [2023,2024,2025,2026]){const tr=R.filter(r=>r.y<yr),te=R.filter(r=>r.y===yr);const w=logit(tr.map(g),tr.map(r=>r.trend));const b=ols(tr.map(f),tr.map(Y));const e=tr.map(r=>Y(r)-dot(b,f(r)));
  for(const r of te){const p=1/(1+Math.exp(-dot(w,g(r))));s.push(p);y.push(r.trend);if(p>=.6)hi.push(r.trend);if(p<=.2)lo.push(r.trend);const z=Math.exp(dot(b,f(r)));c5.push(+(r.ext<=z*Math.exp(q(e,.5))));c8.push(+(r.ext<=z*Math.exp(q(e,.8))))}}
 const m=a=>a.length?+(a.reduce((x,v)=>x+v,0)/a.length).toFixed(3):null;
 const b=ols(R.map(f),R.map(Y));const e=R.map(r=>Y(r)-dot(b,f(r)));const w=logit(R.map(g),R.map(r=>r.trend));
 const ct=R.filter(r=>Math.abs(r.mv)>=.5);
 console.log(T,"AUC",auc(s,y).toFixed(3),"p>=.6:",m(hi),hi.length,"p<=.2:",m(lo),lo.length,"cov",m(c5),m(c8));
 out.push({t:T,band:b.map(v=>+v.toFixed(4)),q50:+q(e,.5).toFixed(4),q80:+q(e,.8).toFixed(4),trend:w.map(v=>+v.toFixed(4)),cont:m(ct.map(r=>+(Math.sign(r.mv)*r.rest>0)))});}
fs.writeFileSync("model.json",JSON.stringify(out));out.forEach(o=>console.log(JSON.stringify(o)+","));
const u=rows.map(r=>r.rg).sort((a,b)=>a-b);console.log("rg p1/p99",u[Math.floor(u.length*.01)],u[Math.floor(u.length*.99)]);
