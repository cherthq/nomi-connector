/** Local operator dashboard. Railway credentials stay in the existing CLI session; API tokens stay on the server. */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const folder = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(readFileSync(join(folder,'dashboard-config.json'),'utf8'));
const page = readFileSync(join(folder,'analytics-dashboard.html'));
const capability = randomUUID();
let pending;
const refresh = () => pending ??= new Promise((resolve,reject) => {
  const code = `const base='http://127.0.0.1:'+process.env.PORT;const headers={authorization:'Bearer '+process.env.OPERATOR_TOKEN};const values=await Promise.all(['/operator/analytics','/operator/summary'].map(async path=>{const r=await fetch(base+path,{headers,signal:AbortSignal.timeout(10000)});if(!r.ok)throw new Error('unavailable');return r.json();}));console.log(JSON.stringify({analytics:values[0],service:values[1]}));`;
  const child = spawn(config.npx ?? 'npx',['--yes','@railway/cli@5.77.1','ssh','--project',config.project,'--service',config.service,'--environment',config.environment,'--','node','--input-type=module','-e',code],{cwd:config.cwd,stdio:['ignore','pipe','pipe']});
  let output = '';
  const timeout = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('Refresh timed out. Check your Railway CLI sign-in and try again.')); },45000);
  child.stdout.on('data',chunk => { output += chunk; if(output.length > 2_000_000) child.kill('SIGTERM'); });
  child.stderr.resume();
  child.on('error',() => { clearTimeout(timeout); reject(new Error('Could not start Railway CLI.')); });
  child.on('close',status => { clearTimeout(timeout); try { if(status !== 0)throw new Error(); resolve(JSON.parse(output)); } catch { reject(new Error('Could not refresh. Check your Railway CLI sign-in and connection.')); } });
}).finally(() => { pending=undefined; });
const server = createServer(async(req,res) => {
  const host = `127.0.0.1:${server.address().port}`;
  res.setHeader('Cache-Control','no-store'); res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer'); res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
  if(req.headers.host !== host || req.method !== 'GET' || (req.headers.origin && req.headers.origin !== `http://${host}`)) { res.writeHead(404);res.end();return; }
  if(req.url === `/${capability}/`) {res.setHeader('Content-Type','text/html; charset=utf-8');res.end(page);return;}
  if(req.url === `/${capability}/data`) {
    res.setHeader('Content-Type','application/json');
    try {res.end(JSON.stringify(await refresh()));} catch(error) {res.writeHead(502);res.end(JSON.stringify({error:error.message}));}
    return;
  }
  res.writeHead(404);res.end();
});
server.listen(0,'127.0.0.1',() => {
  const url=`http://127.0.0.1:${server.address().port}/${capability}/`;
  console.log(`Nomi analytics: ${url}\nKeep this window open. Close it to stop the dashboard.`);
  if(process.env.NOMI_DASHBOARD_NO_OPEN !== '1') { const opener=spawn('open',[url],{stdio:'ignore'});opener.on('error',()=>console.log('Open the URL above in your browser.')); }
});
