const { chromium, devices } = require('playwright');
const names=['Ben','Harry','Arda','Benny','Fronda','Lubickz','Nathan','Haztaz','Lost','Jdep','Boz','Mika'];
const teams=[{name:'Apex',colour:'#E8192C'},{name:'Vortex',colour:'#7FB2FF'},{name:'Nord',colour:'#FFD426'}];
const drivers=names.map((n,i)=>({id:'d'+i,name:n,number:String(i+1),team:teams[i%3].name,nationality:'GB'}));
const race=r=>({round:r,name:'Round '+r,track:'Circuit '+r,date:'2026-11-0'+((r%9)+1),
  results:drivers.map((d,i)=>({driver:d.name,driverId:d.id,pos:((i+r)%drivers.length)+1})).sort((a,b)=>a.pos-b.pos)});
const cls=()=>({drivers,teams,races:[1,2,3,4,5,6,7,8].map(race),points:{table:[25,18,15,12,10,8,6,4,2,1],fastestLap:1,dotd:0}});
const RECORD={gt3:cls(),gt4:cls(),truck:cls()};

(async()=>{
  const b=await chromium.launch();
  // A mid-range phone on a slow connection: the actual audience.
  const ctx=await b.newContext({ ...devices['iPhone 13'] });
  const p=await ctx.newPage();
  const bytes={}; let total=0;
  p.on('response', async r => {
    try {
      const len = Number((await r.allHeaders())['content-length'] || 0);
      const n = r.url().split('/').pop().split('?')[0] || 'doc';
      const type = r.request().resourceType();
      bytes[type] = (bytes[type]||0) + len; total += len;
    } catch {}
  });
  const cdp = await ctx.newCDPSession(p);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', {
    offline:false, downloadThroughput: 1.6*1024*1024/8, uploadThroughput: 750*1024/8, latency: 150 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await p.route('**/api.jsonbin.io/**',r=>r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({record:RECORD})}));
  await p.route('**/*.workers.dev/**',r=>r.fulfill({status:200,contentType:'application/json',body:'{}'}));

  const t0 = Date.now();
  await p.goto('http://localhost:8791/index.html', { waitUntil: 'load' });
  const loadMs = Date.now() - t0;
  const paint = await p.evaluate(() => {
    const e = performance.getEntriesByType('paint');
    const nav = performance.getEntriesByType('navigation')[0] || {};
    return { fcp: Math.round((e.find(x=>x.name==='first-contentful-paint')||{}).startTime||0),
             dcl: Math.round(nav.domContentLoadedEventEnd||0),
             load: Math.round(nav.loadEventEnd||0) };
  });
  await p.waitForTimeout(3500);
  const lcp = await p.evaluate(() => new Promise(res => {
    let v = 0;
    try { new PerformanceObserver(l => { for (const e of l.getEntries()) v = Math.round(e.startTime); })
      .observe({type:'largest-contentful-paint', buffered:true}); } catch {}
    setTimeout(() => res(v), 300);
  }));
  console.log('--- phone, 1.6Mbps, 4x CPU slowdown ---');
  console.log('first paint      ', paint.fcp + 'ms');
  console.log('largest paint    ', lcp + 'ms');
  console.log('DOM ready        ', paint.dcl + 'ms');
  console.log('load event       ', paint.load + 'ms  (wall ' + loadMs + 'ms)');
  console.log('bytes by type    ', Object.entries(bytes).map(([k,v])=>`${k} ${Math.round(v/1024)}k`).join(', '));
  console.log('total transferred', Math.round(total/1024) + 'k');
  await b.close();
})();
