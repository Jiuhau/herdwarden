import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {Accounts,launchCommand} from './accounts.mjs';
import {adapters} from './adapters.mjs';
import {manifest} from './manifest.mjs';
import {PYTHON} from './host.mjs';
import {loadConfig} from '../../src/config.mjs';
import {contentDigest} from './paseo-verification.mjs';
import {sharedScript} from './shared-scripts.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
export function createVerificationSnapshot(s){
 const here=path.resolve(import.meta.dirname,'..');
 return async function snapshot(){
  const packageHash=await contentDigest(s.paseoDir,{exclude:['verified.json']});
  const accounts=new Accounts(s),data=accounts.registry(),list=accounts.usable(data);
  if(accounts.registryProblem||list.length!==data.accounts.filter(a=>a.launcher&&adapters[a.client]).length)throw Error('登记或正式入口无法完整核验');
  const loaded=manifest({...s,data:'<scheduler-data>',requireVerified:false},list,data);
  const entryFiles=[...new Set([...list.map(a=>launchCommand(a).at(-1)),...list.map(a=>path.join(s.launchers,a.client+'-launcher.ps1')),
    ...['agents-registry.ps1','agents-registry.mjs'].map(name=>sharedScript('bin/'+name)),...loadConfig().scheduler.check.files])].sort();
  const entries=entryFiles.map(file=>[file,fs.existsSync(file)?hash(fs.readFileSync(file)):null]);
  const settings=Object.fromEntries(Object.entries(s).filter(([k])=>!['data','paseoRoot','paseoDir','paseoHome','db','tokenFile','instance'].includes(k)).sort(([a],[b])=>a.localeCompare(b)));
  return {runtime:hash(JSON.stringify({version:s.paseoVersion,packageHash,entries,code:loaded.code,environment:loaded.environment,registry:hash(fs.readFileSync(s.registry)),settings,
    executables:[process.execPath,PYTHON].map(file=>hash(fs.readFileSync(file)))})),
    checks:await contentDigest(here,{skipDirectories:['node_modules','__pycache__']})};
};
}
