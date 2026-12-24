// Mirrors GitHub Pages: gzip for text, as-is for images. Without this the
// baseline counts 131k of CSS that real visitors never download.
const http=require('http'),fs=require('fs'),p=require('path'),zlib=require('zlib');
const T={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json',
  '.webp':'image/webp','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml','.ico':'image/x-icon'};
http.createServer((rq,rs)=>{
  let f=decodeURIComponent(rq.url.split('?')[0]); if(f==='/')f='/index.html';
  const full=p.join(process.cwd(),f);
  if(!full.startsWith(process.cwd())||!fs.existsSync(full)||fs.statSync(full).isDirectory()){rs.writeHead(404);return rs.end();}
  const ext=p.extname(full), buf=fs.readFileSync(full);
  const gz=/^(text|application\/(javascript|json))/.test(T[ext]||'')||['.html','.js','.css','.json','.svg'].includes(ext);
  const h={'content-type':T[ext]||'application/octet-stream','cache-control':'no-store'};
  if(gz&&/gzip/.test(rq.headers['accept-encoding']||'')){const z=zlib.gzipSync(buf,{level:9});
    rs.writeHead(200,{...h,'content-encoding':'gzip','content-length':z.length});return rs.end(z);}
  rs.writeHead(200,{...h,'content-length':buf.length}); rs.end(buf);
}).listen(8791,()=>console.log('gzip server up'));
