// Mirrors GitHub Pages: gzip for text, as-is for images. Without this the
// baseline counts 131k of CSS that real visitors never download.
const http=require('http'),fs=require('fs'),p=require('path'),zlib=require('zlib');
const T={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json',
  '.webp':'image/webp','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml','.ico':'image/x-icon'};
// Mounted at /FGE/ because that is where GitHub Pages serves it, and
// index.html carries <base href="/FGE/">. Serving at / instead would hide
// every path bug the base href exists to prevent.
//
// A path with no file behind it gets 404.html, status 404, exactly as
// Pages does -- that is what makes deep links testable here at all.
const ROOT = '/FGE/';
http.createServer((rq,rs)=>{
  let f=decodeURIComponent(rq.url.split('?')[0]);
  if(f===ROOT.slice(0,-1)){rs.writeHead(301,{location:ROOT});return rs.end();}
  if(f.indexOf(ROOT)!==0){rs.writeHead(404);return rs.end('not under '+ROOT);}
  f='/'+f.slice(ROOT.length); if(f==='/')f='/index.html';
  let full=p.join(process.cwd(),f);
  if(!full.startsWith(process.cwd())||!fs.existsSync(full)||fs.statSync(full).isDirectory()){
    const nf=p.join(process.cwd(),'404.html');
    if(!fs.existsSync(nf)){rs.writeHead(404);return rs.end();}
    const body=fs.readFileSync(nf);
    rs.writeHead(404,{'content-type':'text/html','content-length':body.length,'cache-control':'no-store'});
    return rs.end(body);
  }
  const ext=p.extname(full), buf=fs.readFileSync(full);
  const gz=/^(text|application\/(javascript|json))/.test(T[ext]||'')||['.html','.js','.css','.json','.svg'].includes(ext);
  const h={'content-type':T[ext]||'application/octet-stream','cache-control':'no-store'};
  if(gz&&/gzip/.test(rq.headers['accept-encoding']||'')){const z=zlib.gzipSync(buf,{level:9});
    rs.writeHead(200,{...h,'content-encoding':'gzip','content-length':z.length});return rs.end(z);}
  rs.writeHead(200,{...h,'content-length':buf.length}); rs.end(buf);
}).listen(8791,()=>console.log('gzip server up'));
