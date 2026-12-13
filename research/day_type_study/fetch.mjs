import fs from "fs";
const K={nifty:"NSE_INDEX%7CNifty%2050",vix:"NSE_INDEX%7CIndia%20VIX"};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
for(const [n,k] of Object.entries(K)){
  const all=new Map();
  for(let y=2022;y<=2026;y++)for(let m=1;m<=12;m++){
    const a=`${y}-${String(m).padStart(2,"0")}-01`; if(a>"2026-12-12")break;
    const last=new Date(Date.UTC(y,m,0)).toISOString().slice(0,10); const b=last>"2026-12-11"?"2026-12-11":last;
    let ok=false;
    for(let t=0;t<4&&!ok;t++){ const r=await fetch(`https://api.upstox.com/v3/historical-candle/${k}/minutes/5/${b}/${a}`,{headers:{Accept:"application/json"}});
      if(r.ok){const j=await r.json(); for(const c of j.data.candles)all.set(c[0],c.slice(0,5)); ok=true;} else {console.log(n,a,r.status,(await r.text()).slice(0,120)); await sleep(1500*(t+1));}}
    await sleep(150);
  }
  const rows=[...all.values()].sort((x,y)=>x[0]<y[0]?-1:1); fs.writeFileSync(`raw/${n}_5m.json`,JSON.stringify(rows));
  const days=new Map(); for(const r of rows){const d=r[0].slice(0,10);days.set(d,(days.get(d)||0)+1)}
  const cnt={}; for(const v of days.values())cnt[v]=(cnt[v]||0)+1;
  console.log(n,rows.length,"bars",days.size,"days",rows[0]?.[0],rows.at(-1)?.[0],"bars/day",JSON.stringify(cnt));
}
