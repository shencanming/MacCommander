import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createAgentDeliveryState} from './mac-ws-client-state.mjs';
import {createMacProcessManager} from './mac-process-manager.mjs';
import {createMacFileService} from './mac-file-ops.mjs';
import {createMacDocumentService} from './mac-document-service.mjs';
import {createMacBlenderService} from './mac-blender.mjs';
import {createMacBrowserService} from './mac-browser.mjs';
import {createMacDesktopService} from './mac-desktop.mjs';
import {createMacCodeService} from './mac-code.mjs';
import {createMacLlmService} from './mac-llm.mjs';
import {createMacSandbox, defaultSensitiveReadRoots, canonicalPath as sandboxCanonicalPath, within} from './mac-sandbox.mjs';
import {startLocalIpcServer, callNativeDesktopIpc} from './mac-local-ipc.mjs';

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const AX_ACTION_BIN=process.env.PRIVATE_MCP_AX_ACTION_BIN||path.join(__dirname,'vendor','ax-action');
const resolveBundledScript=name=>{const inData=path.join(dataDir,name);return fsSync.existsSync(inData)?inData:path.join(__dirname,name);};
export const dataDir=process.env.PRIVATE_MCP_DATA_DIR?path.resolve(process.env.PRIVATE_MCP_DATA_DIR):path.join(os.homedir(),'Library/Application Support/Private MCP');
const uidSuffix=typeof process.getuid==='function'?`-${process.getuid()}`:'';
const defaultTempDir=path.join(os.tmpdir(),`maccommander-tmp${uidSuffix}`);
function resolveSafeTempDir(){
 const raw=process.env.PRIVATE_MCP_TEMP_DIR?path.resolve(process.env.PRIVATE_MCP_TEMP_DIR):defaultTempDir;
 const forbidden=[path.resolve('/'),path.resolve('/tmp'),path.resolve('/private/tmp'),path.resolve(os.tmpdir()),path.resolve(os.homedir())].map(sandboxCanonicalPath);
 const canRaw=sandboxCanonicalPath(raw);
 if(forbidden.some(f=>f===canRaw||(process.platform==='darwin'&&f.toLowerCase()===canRaw.toLowerCase())))return null;
 return raw;
}
export const tempDir=resolveSafeTempDir()||defaultTempDir;
function ensureDedicatedTempDirSync(){
 const target=resolveSafeTempDir();
 if(!target)return null;
 try{
  fsSync.mkdirSync(target,{recursive:true,mode:0o700});
  const st=fsSync.lstatSync(target);
  if(st.isSymbolicLink()||!st.isDirectory())return null;
  if(typeof process.getuid==='function'&&st.uid!==process.getuid())return null;
  fsSync.chmodSync(target,0o700);
  const after=fsSync.lstatSync(target);
  if((after.mode&0o077)!==0)return null;
  return sandboxCanonicalPath(target);
 }catch{
  return null;
 }
}
let resolvedTempDir=ensureDedicatedTempDirSync();
const abs=p=>p==='~'?os.homedir():p.startsWith('~/')?path.join(os.homedir(),p.slice(2)):path.isAbsolute(p)?p:(()=>{throw Error('Use an absolute path or ~/ path.');})();
const text=value=>({content:[{type:'text',text:JSON.stringify(value)}]});
const activeChildren=new Set();
const RTK_CANDIDATES=[path.join(os.homedir(),'.local/bin/rtk'),'/opt/homebrew/bin/rtk','/usr/local/bin/rtk'];
function findRtkBinary(){
 for(const p of RTK_CANDIDATES){
  try{if(fsSync.existsSync(p))return p;}catch{}
 }
 return null;
}
function maybeRewriteWithRtk(command,raw=false){
 if(process.env.PRIVATE_MCP_ENABLE_RTK!=='1'||raw===true)return {command,rewritten:false};
 const trimmed=String(command||'').trim();
 if(!trimmed||/^rtk(?:\s|$)/.test(trimmed)||/\brtk\s+bypass\b/.test(trimmed))return {command,rewritten:false};
 const rtkPath=findRtkBinary();
 if(!rtkPath)return {command,rewritten:false};
 try{
  const res=spawnSync(rtkPath,['rewrite',command],{encoding:'utf8',timeout:1500,stdio:['ignore','pipe','ignore']});
  if(res.error||(res.status!==0&&res.status!==3))return {command,rewritten:false};
  const out=(res.stdout||'').trim();
  if(!out||out===trimmed)return {command,rewritten:false};
  const rewritten=out.startsWith('rtk ')?`${rtkPath} ${out.slice(4)}`:out;
  return {command:rewritten,rewritten:true};
 }catch{
  return {command,rewritten:false};
 }
}
const defaultDenyPatterns=[
 '(^|\\s)rm\\s+-[^\\n]*r[^\\n]*f[^\\n]*\\s+/(?:\\s|$)',
 '\\bmkfs(?:\\.[a-z0-9]+)?\\b',
 '\\bdiskutil\\s+erase',
 '\\bdd\\b[^\\n]*\\bof=/dev/',
 '\\bshutdown\\b',
 '\\breboot\\b',
 '\\bhalt\\b',
 '\\bkillall\\s+-9\\b'
];
let accessPolicy={mode:'restricted',allowedRoots:[os.homedir()],writeRoots:[os.homedir()],denyWriteRoots:[dataDir],denyReadRoots:defaultSensitiveReadRoots({allowKeychainRead:false,dataDir}),denyPatterns:defaultDenyPatterns.map(p=>new RegExp(p,'i'))};
let sandbox=createMacSandbox({mode:'off',allowedRoots:[os.homedir()],writeRoots:[os.homedir()],denyWriteRoots:[dataDir],denyReadRoots:accessPolicy.denyReadRoots,dataDir,tempRoots:resolvedTempDir?[resolvedTempDir]:[]});
let configuredPublicUrl=null;
function classifyError(error){
 const msg=error?.message||String(error);
 if(/^\[(NOT_FOUND|DENIED_POLICY|DENIED_SANDBOX|DENIED_SYSTEM|CONFLICT)\]/.test(msg))return msg;
 if(/(?:outside the configured (?:allowed|writable) roots|(?:read|write)-deny list|command guardrail)/i.test(msg))return '[DENIED_POLICY] '+msg;
 if(error?.code==='EPERM'||error?.code==='EACCES'||error?.code==='EROFS'||/Operation not permitted|Permission denied/i.test(msg))return '[DENIED_SYSTEM] '+msg;
 if(/\bexpectedSha256\b.*(?:does not match|was provided)|\bSHA256 mismatch\b/i.test(msg))return '[CONFLICT] '+msg;
 if(error?.code==='ENOENT'||/^ENOENT:/i.test(msg))return '[NOT_FOUND] '+msg;
 return msg;
}
function shellErrorMeta(result){
 if(!result||result.exitCode===0)return {};
 const errText=(result.stderr||'')+'\n'+(result.stdout||'');
 if(/Operation not permitted|sandbox-exec/i.test(errText)){
  if(sandbox.mode==='sandbox-exec'&&!/^\/(?:Applications|System|Library|usr|bin|sbin)\b/m.test(errText)){
   return {errorCategory:'DENIED_SANDBOX',errorHint:'[DENIED_SANDBOX] Command was blocked by sandbox-exec (e.g. writing outside writeRoots or reading ~/.ssh / Keychains).'};
  }
  return {errorCategory:'DENIED_SYSTEM',errorHint:'[DENIED_SYSTEM] Command was blocked by macOS system/TCC protection.'};
 }
 if(/Permission denied|Read-only file system/i.test(errText)){
  return {errorCategory:'DENIED_SYSTEM',errorHint:'[DENIED_SYSTEM] Permission denied or read-only filesystem.'};
 }
 if(/No such file or directory/i.test(errText)){
  return {errorCategory:'NOT_FOUND',errorHint:'[NOT_FOUND] Target path or command was not found.'};
 }
 return {};
}
const pathLocks=new Map();
async function withPathLock(paths,fn){
 const keys=[...new Set((Array.isArray(paths)?paths:[paths]).filter(Boolean).map(p=>path.resolve(p)))].sort();
 if(!keys.length)return fn();
 const releases=[];
 try{
  for(const key of keys){
   const prev=pathLocks.get(key)||Promise.resolve();
   let release;
   const next=new Promise(r=>{release=r;});
   const tail=prev.then(()=>next);
   pathLocks.set(key,tail);
   releases.push({key,tail,release});
   await prev;
  }
  return await fn();
 }finally{
  for(let i=releases.length-1;i>=0;i--){
   const {key,tail,release}=releases[i];
   if(pathLocks.get(key)===tail)pathLocks.delete(key);
   release();
  }
 }
}
const processManager=createMacProcessManager({maxSessions:64,commandWrapper:options=>sandbox.wrapCommand(options)});
const macFileService=createMacFileService({
 backupDir:path.join(dataDir,'backups'),
 resolveExistingPath:target=>assertExistingPathAllowed(abs(target)),
 resolveWritePath:target=>assertWritePathAllowed(abs(target)),
 isPathReadDenied:target=>isPathReadDenied(target),
 getDenyReadRoots:()=>(accessPolicy.mode==='full'?[]:accessPolicy.denyReadRoots),
 withPathLock
});
const macDocumentService=createMacDocumentService({
 backupDir:path.join(dataDir,'backups'),
 resolveExistingPath:target=>assertExistingPathAllowed(abs(target)),
 resolveWritePath:target=>assertWritePathAllowed(abs(target)),
 run:(exe,args,options)=>run(exe,args,options),
 helperPath:resolveBundledScript('mac-document-helper.py')
});
const macBlenderService=createMacBlenderService({
 dataDir,
 bridgeScript:resolveBundledScript('private-mcp-blender-bridge.py'),
 resolveExistingPath:target=>assertExistingPathAllowed(abs(target)),
 resolveWritePath:target=>assertBlenderWritePathAllowed(abs(target))
});
const macBrowserService=createMacBrowserService({dataDir});
const macCodeService=createMacCodeService({
 backupDir:path.join(dataDir,'backups'),
 resolveExistingPath:target=>assertExistingPathAllowed(abs(target)),
 resolveWritePath:target=>assertWritePathAllowed(abs(target)),
 isPathReadDenied:target=>isPathReadDenied(target),
 getDenyReadRoots:()=>(accessPolicy.mode==='full'?[]:accessPolicy.denyReadRoots),
 withPathLock
});
const macLlmService=createMacLlmService({
 dataDir,
 resolveExistingPath:target=>assertExistingPathAllowed(abs(target))
});
function assertDesktopHelperAvailable(helper,tool){
 if(helper&&fsSync.existsSync(helper))return;
 const err=Error(`Optional macOS desktop helper binary was not found at "${helper}". "${tool}" requires installing "Private MCP Desktop.app" into your data directory (${dataDir}) and granting macOS Accessibility and Screen Recording permissions. See README.md for setup instructions.`);
 err.code='ENOENT';
 throw err;
}
let macDesktopService=null;
let macDesktopHelper=null;
const execNativeDesktop=async(helper,mode,payload={},timeoutMs=15000)=>{
 const ipcRes=await callNativeDesktopIpc({dataDir,mode,args:payload,timeoutMs});
 if(ipcRes?.available)return ipcRes.result;
 assertDesktopHelperAvailable(helper,mode);
 const r=await run(helper,[mode,JSON.stringify(payload)]);
 if(r.exitCode!==0)throw Error(r.stderr||r.stdout||'Mac operation failed.');
 return JSON.parse(r.stdout);
};
const desktopServiceFor=helper=>{
 if(!macDesktopService||macDesktopHelper!==helper){
  macDesktopHelper=helper;
  macDesktopService=createMacDesktopService({
   helperPath:helper,
   runHelper:(exe,args,options)=>{assertDesktopHelperAvailable(exe,'mac_desktop');return run(exe,args,options);},
   callNative:(mode,payload,timeoutMs)=>callNativeDesktopIpc({dataDir,mode,args:payload,timeoutMs})
  });
 }
 return macDesktopService;
};
export function configureAccessPolicy({
 mode='restricted',
 allowedRoots=[os.homedir()],
 writeRoots,
 denyWriteRoots=[],
 denyReadRoots=[],
 protectDataDir=true,
 commandDenyPatterns=[],
 sandboxMode='sandbox-exec',
 sandboxNetwork='allow',
 allowKeychainRead=false,
 sandboxImage='node:22-alpine'
}={}){
 if(!['restricted','full'].includes(mode))throw Error('macAccessMode must be restricted or full.');
 if(!Array.isArray(allowedRoots)||allowedRoots.some(p=>typeof p!=='string'||!path.isAbsolute(p)))throw Error('allowedRoots must contain absolute paths.');
 if(writeRoots!==undefined&&(!Array.isArray(writeRoots)||writeRoots.some(p=>typeof p!=='string'||!path.isAbsolute(p))))throw Error('writeRoots must contain absolute paths.');
 if(!Array.isArray(denyWriteRoots)||denyWriteRoots.some(p=>typeof p!=='string'||!path.isAbsolute(p)))throw Error('denyWriteRoots must contain absolute paths.');
 if(!Array.isArray(denyReadRoots)||denyReadRoots.some(p=>typeof p!=='string'||!path.isAbsolute(p)))throw Error('denyReadRoots must contain absolute paths.');
 if(!Array.isArray(commandDenyPatterns)||commandDenyPatterns.some(p=>typeof p!=='string'||!p))throw Error('commandDenyPatterns must contain non-empty strings.');
 resolvedTempDir=ensureDedicatedTempDirSync();
 // Omitted writeRoots keeps the legacy behaviour: write wherever you can read.
 const effectiveWriteRoots=[...new Set(Array.isArray(writeRoots)&&writeRoots.length?writeRoots:allowedRoots)];
 const effectiveDenyWriteRoots=[...new Set([...denyWriteRoots,...(protectDataDir?[dataDir]:[])])];
 const effectiveDenyReadRoots=[...new Set([...defaultSensitiveReadRoots({allowKeychainRead:allowKeychainRead===true,dataDir:protectDataDir?dataDir:null}),...denyReadRoots])];
 accessPolicy={mode,allowedRoots:[...new Set(allowedRoots)],writeRoots:effectiveWriteRoots,denyWriteRoots:effectiveDenyWriteRoots,denyReadRoots:effectiveDenyReadRoots,denyPatterns:[...defaultDenyPatterns,...commandDenyPatterns].map(p=>new RegExp(p,'i'))};
 sandbox=createMacSandbox({
  mode:mode==='full'&&sandboxMode==='sandbox-exec'?'off':sandboxMode,
  allowedRoots:accessPolicy.allowedRoots,
  writeRoots:accessPolicy.writeRoots,
  denyWriteRoots:accessPolicy.denyWriteRoots,
  denyReadRoots:accessPolicy.denyReadRoots,
  dataDir:protectDataDir?dataDir:null,
  tempRoots:resolvedTempDir?[resolvedTempDir]:[],
  network:sandboxNetwork,
  allowKeychainRead:allowKeychainRead===true,
  dockerImage:sandboxImage
 });
}
async function resolvedRoots(roots=accessPolicy.allowedRoots){
 const resolved=[];
 for(const root of roots){
  try{resolved.push(await fs.realpath(root));}catch(error){if(error.code!=='ENOENT')throw error;}
 }
 return resolved;
}
async function resolveCanonicalWithMissingTail(target,depth=0){
 if(depth>16)throw Error('Symlink resolution depth exceeded.');
 const absTarget=path.resolve(target);
 let ancestor=absTarget;
 while(true){
  try{
   const realAncestor=await fs.realpath(ancestor);
   return path.join(realAncestor,path.relative(ancestor,absTarget));
  }catch(error){
   if(error.code!=='ENOENT')throw error;
   // Detect dangling symlinks before backing up to the parent directory
   try{
    const st=await fs.lstat(ancestor);
    if(st.isSymbolicLink()){
     const linkTarget=await fs.readlink(ancestor);
     const resolvedLink=path.resolve(path.dirname(ancestor),linkTarget);
     const tail=path.relative(ancestor,absTarget);
     return resolveCanonicalWithMissingTail(tail?path.join(resolvedLink,tail):resolvedLink,depth+1);
    }
   }catch(lstatErr){
    if(lstatErr.code!=='ENOENT')throw lstatErr;
   }
   const parent=path.dirname(ancestor);
   if(parent===ancestor)return absTarget;
   ancestor=parent;
  }
 }
}
async function assertNotReadDenied(resolved,rawTarget=resolved){
 if(accessPolicy.mode==='full'||!accessPolicy.denyReadRoots.length)return;
 const lexicalRaw=path.resolve(rawTarget);
 const lexicalResolved=path.resolve(resolved);
 for(const root of accessPolicy.denyReadRoots){
  const lexicalRoot=path.resolve(root);
  if(within(lexicalRoot,lexicalRaw)||within(lexicalRoot,lexicalResolved)){
   throw Error('Path is in the configured read-deny list.');
  }
  const canonicalRoot=await resolveCanonicalWithMissingTail(root);
  if(within(canonicalRoot,lexicalResolved)){
   throw Error('Path is in the configured read-deny list.');
  }
 }
}
async function isPathReadDenied(target){
 if(accessPolicy.mode==='full'||!accessPolicy.denyReadRoots.length)return false;
 try{
  const lexical=path.resolve(target);
  await assertNotReadDenied(lexical,lexical);
  let real;
  try{
   real=await fs.realpath(lexical);
  }catch(err){
   if(err?.code==='ENOENT')real=await resolveCanonicalWithMissingTail(lexical);
   else return true;
  }
  await assertNotReadDenied(real,lexical);
  return false;
 }catch{
  return true;
 }
}
async function assertNotWriteDenied(resolved,rawTarget=resolved){
 if(!accessPolicy.denyWriteRoots.length)return;
 const lexicalRaw=path.resolve(rawTarget);
 const lexicalResolved=path.resolve(resolved);
 for(const root of accessPolicy.denyWriteRoots){
  const lexicalRoot=path.resolve(root);
  if(within(lexicalRoot,lexicalRaw)||within(lexicalRoot,lexicalResolved)){
   throw Error('Path is in the configured write-deny list.');
  }
  const canonicalRoot=await resolveCanonicalWithMissingTail(root);
  if(within(canonicalRoot,resolved)){
   throw Error('Path is in the configured write-deny list.');
  }
 }
}
async function assertExistingPathAllowed(target){
 if(accessPolicy.mode==='full')return target;
 // Check lexical read-deny BEFORE realpath to avoid existence-oracle leaks
 await assertNotReadDenied(target,target);
 const real=await fs.realpath(target);
 await assertNotReadDenied(real,target);
 resolvedTempDir=ensureDedicatedTempDirSync();
 const roots=await resolvedRoots(accessPolicy.allowedRoots);
 if(resolvedTempDir&&!roots.includes(resolvedTempDir))roots.push(resolvedTempDir);
 if(!roots.some(root=>within(root,real)))throw Error('Path is outside the configured allowed roots.');
 return real;
}
async function assertWritePathAllowed(target,{createDirs=false}={}){
 if(accessPolicy.mode==='full')return target;
 let resolved;
 if(!createDirs){
  await assertNotReadDenied(target,target);
  try{
   resolved=await fs.realpath(target);
  }catch(err){
   if(err?.code==='ENOENT'){
    resolved=await resolveCanonicalWithMissingTail(target);
   }else{
    throw err;
   }
  }
 }else{
  resolved=await resolveCanonicalWithMissingTail(target);
 }
 await assertNotWriteDenied(resolved,target);
 await assertNotReadDenied(resolved,target);
 resolvedTempDir=ensureDedicatedTempDirSync();
 const roots=await resolvedRoots(accessPolicy.writeRoots);
 if(resolvedTempDir&&!roots.includes(resolvedTempDir))roots.push(resolvedTempDir);
 if(!roots.some(root=>within(root,resolved)))throw Error('Path is outside the configured writable roots.');
 return resolved;
}
async function assertBlenderWritePathAllowed(target){
 return assertWritePathAllowed(target,{createDirs:true});
}
function assertCommandAllowed(command){
 if(accessPolicy.mode==='full')return;
 for(const pattern of accessPolicy.denyPatterns)if(pattern.test(command))throw Error('Command rejected by the configured Mac command guardrail.');
}
function normalizedEnv(overrides){
 if(overrides===undefined)return process.env;
 if(!overrides||typeof overrides!=='object'||Array.isArray(overrides))throw Error('env must be an object of string values.');
 const entries=Object.entries(overrides);
 if(entries.length>128)throw Error('env supports at most 128 variables.');
 const env={...process.env};
 for(const [key,value] of entries){
  if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))throw Error(`Invalid environment variable name: ${key}`);
  if(typeof value!=='string'||Buffer.byteLength(value)>8192)throw Error(`Environment variable ${key} must be a string up to 8192 bytes.`);
  env[key]=value;
 }
 return env;
}
async function run(exe,args,{cwd=os.homedir(),timeoutMs=30000,env=process.env}={}){
 return new Promise((resolve,reject)=>{
  const child=spawn(exe,args,{cwd,detached:true,stdio:['ignore','pipe','pipe'],env});
  activeChildren.add(child);
  let stdout='',stderr='',bytes=0,limited=false,timedOut=false;
  const stop=()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}};
  const timer=setTimeout(()=>{timedOut=true;stop();},timeoutMs);
  const collect=target=>chunk=>{bytes+=chunk.length;if(bytes>262144){limited=true;stop();return;}if(target==='out')stdout+=chunk.toString();else stderr+=chunk.toString();};
  child.stdout.on('data',collect('out'));child.stderr.on('data',collect('err'));
  child.on('error',e=>{activeChildren.delete(child);clearTimeout(timer);reject(e);});
  child.on('close',(code,signal)=>{activeChildren.delete(child);clearTimeout(timer);resolve({exitCode:code,signal,stdout,stderr,timedOut,outputLimited:limited});});
 });
}
async function executeProcessAction(args,context={}){
 const rawAction=typeof args?.action==='string'?args.action:'';
 const actionAlias={start_process:'start',read_process_output:'output',interact_with_process:'input',force_terminate:'terminate',list_sessions:'list'}[rawAction]||rawAction;
 const clientId=typeof context?.clientId==='string'&&context.clientId?context.clientId:sessionIdOf(args,context);
 if(actionAlias==='start'){
  if(typeof args.command!=='string'||!args.command.trim())throw Error('mac_process start requires command.');
  assertCommandAllowed(args.command);
  const cwd=await assertExistingPathAllowed(args.cwd?abs(args.cwd):os.homedir());
  const started=processManager.start({command:args.command,cwd,env:normalizedEnv(args.env),ownerClientId:clientId});
  if(Number.isInteger(args.waitMs)&&args.waitMs>0){
   const waited=await processManager.wait({sessionId:started.sessionId,timeoutMs:Math.min(args.waitMs,15000)});
   return text(waited);
  }
  return text(started);
 }
 if(actionAlias==='output')return text(await processManager.output(args));
 if(actionAlias==='wait')return text(await processManager.wait(args));
 if(actionAlias==='input')return text(processManager.input(args));
 if(actionAlias==='terminate'){
  const signal=['SIGTERM','SIGINT','SIGKILL'].includes(args.signal)?args.signal:'SIGTERM';
  return text(await processManager.terminate({...args,signal,clientId,forceOwner:args.forceOwner===true}));
 }
 if(actionAlias==='list')return text({sessions:processManager.list({clientId,all:args.all===true})});
 throw Error('Unsupported mac_process action.');
}
async function executeCore(tool,args,helper,context={}){
 const clientId=typeof context?.clientId==='string'&&context.clientId?context.clientId:sessionIdOf(args,context);
 if(tool==='mac_browser'){
  const result=await macBrowserService.execute(args);
  if(typeof result?.dataBase64==='string'){
   const {dataBase64,...metadata}=result;
   return {content:[{type:'image',mimeType:'image/png',data:dataBase64},{type:'text',text:JSON.stringify(metadata)}]};
  }
  return text(result);
 }
 if(tool==='mac_desktop'){
  return text(await desktopServiceFor(helper).execute(args));
 }
 if(tool==='mac_code'){
  return text(await macCodeService.execute(args));
 }
 if(tool==='mac_llm'){
  return text(await macLlmService.execute(args,{...context,clientId}));
 }
 if(tool==='mac_blender'){
  const result=await macBlenderService.execute(args);
  if(typeof result?.dataBase64==='string'){
   const {dataBase64,...metadata}=result;
   return {content:[{type:'image',mimeType:'image/png',data:dataBase64},{type:'text',text:JSON.stringify(metadata)}]};
  }
  return text(result);
 }
 if(tool==='mac_files'){
  const action=typeof args?.action==='string'?args.action:'';
  if(['extract','preview','create','convert','markdown_edit'].includes(action))return macDocumentService.execute(args);
  return macFileService.execute(args);
 }
 if(tool==='mac_process')return executeProcessAction(args,{...context,clientId});
 if(tool==='mac_shell'){
  assertCommandAllowed(args.command);
  const requestedCwd=args.cwd?abs(args.cwd):os.homedir(),cwd=await assertExistingPathAllowed(requestedCwd);
  const rtkInfo=maybeRewriteWithRtk(args.command,args.raw===true);
  const effectiveCommand=rtkInfo.command;
  const rtkMeta=rtkInfo.rewritten?{rtk_rewritten:true}:{};
  const rawAutoBg=args.autoBackgroundMs===undefined?12000:args.autoBackgroundMs;
  const autoBgMs=Number.isInteger(rawAutoBg)&&rawAutoBg>0?Math.min(rawAutoBg,15000):0;
  if(autoBgMs>0){
   const started=processManager.start({command:effectiveCommand,cwd,env:normalizedEnv(args.env),ownerClientId:clientId});
   const waited=await processManager.wait({sessionId:started.sessionId,stream:'combined',timeoutMs:autoBgMs});
   const snap=processManager.snapshot({sessionId:started.sessionId,maxBytes:262144});
   if(snap.status==='running'){
    return text({backgrounded:true,sessionId:snap.sessionId,pid:snap.pid,status:snap.status,stdout:snap.stdout,stderr:snap.stderr,nextCursor:snap.nextCursor,stdoutCursor:snap.stdoutCursor,stderrCursor:snap.stderrCursor,stdoutTruncated:snap.stdoutTruncated,stderrTruncated:snap.stderrTruncated,...rtkMeta,message:'Command exceeded autoBackgroundMs and continues in background. Use mac_process with this sessionId.'});
   }
   processManager.remove(started.sessionId);
   const r={exitCode:snap.exitCode,stdout:snap.stdout,stderr:snap.stderr,signal:snap.signal};
   return text({exit_code:r.exitCode,stdout:r.stdout,stderr:r.stderr,signal:r.signal,timed_out:false,output_limited:snap.stdoutTruncated||snap.stderrTruncated,...rtkMeta,...shellErrorMeta(r)});
  }
  const invocation=sandbox.wrapCommand({command:effectiveCommand,cwd,executable:'/bin/zsh'});
  const result=await run(invocation.exe,invocation.args,{cwd:invocation.cwd||cwd,timeoutMs:args.timeoutMs||30000,env:normalizedEnv(args.env)});
  return text({exit_code:result.exitCode,stdout:result.stdout,stderr:result.stderr,signal:result.signal,timed_out:result.timedOut,output_limited:result.outputLimited,...rtkMeta,...shellErrorMeta(result)});
 }
 if(tool==='mac_list_directory'){
  const dir=await assertExistingPathAllowed(abs(args.path));
  const maxDepth=Number.isInteger(args.depth)?Math.max(1,Math.min(5,args.depth)):1;
  const limit=Number.isInteger(args.limit)?Math.max(1,Math.min(2000,args.limit)):(maxDepth>1?300:2000);
  const offset=Number.isInteger(args.offset)&&args.offset>=0?args.offset:0;
  const includeHidden=args.includeHidden===true;
  const collected=[];
  let truncated=false;
  const walk=async(current,currentDepth)=>{
   const items=(await fs.readdir(current,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name));
   for(const e of items){
    if(!includeHidden&&e.name.startsWith('.'))continue;
    const full=path.join(current,e.name);
    if(await isPathReadDenied(full))continue;
    if(collected.length>=offset+limit+1){truncated=true;return;}
    const type=e.isDirectory()?'directory':e.isSymbolicLink()?'symlink':'file';
    const rel=path.relative(dir,full);
    collected.push(maxDepth>1?{name:e.name,relativePath:rel,type}:{name:e.name,type});
    if(type==='directory'&&currentDepth<maxDepth){
     try{await walk(full,currentDepth+1);}catch{}
     if(truncated)return;
    }
   }
  };
  await walk(dir,1);
  const page=collected.slice(offset,offset+limit);
  const hasMore=collected.length>offset+limit;
  return text({path:dir,depth:maxDepth,offset,limit,entries:page,hasMore,truncated:truncated||hasMore,...(hasMore?{nextOffset:offset+page.length}:{})});
 }
 if(tool==='mac_read_file'){
  const readSingleTextFile=async(rawPath,{offset,length,budgetRemaining=null}={})=>{
   const p=await assertExistingPathAllowed(abs(rawPath)),handle=await fs.open(p,'r');
   try{
    const stat=await handle.stat();
    const paged=offset!==undefined||length!==undefined;
    const maxSize=paged?8*1024*1024:262144;
    if(!stat.isFile()||stat.size>maxSize)throw Error(paged?'Expected a regular file up to 8 MiB for paged reads.':'Expected a regular file up to 256 KiB. Pass offset and length to read larger files by lines.');
    if(budgetRemaining!==null&&!paged&&stat.size>budgetRemaining){
     return {path:p,budgetExceeded:true,bytes:stat.size};
    }
    const content=await handle.readFile();
    if(content.length>maxSize)throw Error('File grew beyond read limit.');
    const decoded=new TextDecoder('utf-8',{fatal:true}).decode(content);
    const fileSha256=createHash('sha256').update(content).digest('hex');
    if(!paged)return {path:p,text:decoded,sha256:fileSha256};
    const allLines=decoded.split(/\r\n?|\n/);
    if(allLines.length>1&&allLines[allLines.length-1]==='')allLines.pop();
    const totalLines=allLines.length;
    const reqOffset=Number.isInteger(offset)?offset:1;
    const reqLength=Number.isInteger(length)?Math.max(1,Math.min(2000,length)):200;
    const startIdx=reqOffset<0?Math.max(0,totalLines+reqOffset):Math.max(0,reqOffset-1);
    const slice=allLines.slice(startIdx,startIdx+reqLength);
    const nextIdx=startIdx+slice.length;
    return {path:p,text:slice.join('\n'),sha256:fileSha256,offset:startIdx+1,length:slice.length,totalLines,hasMore:nextIdx<totalLines,...(nextIdx<totalLines?{nextOffset:nextIdx+1}:{})};
   }finally{await handle.close();}
  };
  if(Array.isArray(args.paths)&&args.paths.length>0){
   if(args.paths.length>16)throw Error('mac_read_file batch supports at most 16 paths.');
   const maxTotalBytes=Number.isInteger(args.maxTotalBytes)?Math.max(1024,Math.min(524288,args.maxTotalBytes)):524288;
   const files=[];
   let totalBytes=0;
   let okCount=0;
   let truncated=false;
   for(const item of args.paths){
    if(typeof item!=='string'||!item.trim()){
     files.push({path:String(item||''),ok:false,error:'Invalid path.'});
     continue;
    }
    try{
     const remaining=maxTotalBytes-totalBytes;
     if(remaining<=0){
      const allowed=await assertExistingPathAllowed(abs(item));
      truncated=true;
      files.push({path:allowed,ok:false,truncated:true,error:'Batch maxTotalBytes budget exceeded; read individually with offset/length.'});
      continue;
     }
     const res=await readSingleTextFile(item,{offset:args.offset,length:args.length,budgetRemaining:remaining});
     if(res.budgetExceeded){
      truncated=true;
      files.push({path:res.path,ok:false,truncated:true,bytes:res.bytes,error:'Batch maxTotalBytes budget exceeded; read individually with offset/length.'});
      continue;
     }
     const bytes=Buffer.byteLength(res.text,'utf8');
     if(totalBytes+bytes>maxTotalBytes){
      truncated=true;
      files.push({path:res.path,ok:false,truncated:true,bytes,error:'Batch maxTotalBytes budget exceeded; read individually with offset/length.'});
      continue;
     }
     totalBytes+=bytes;
     okCount++;
     files.push({ok:true,...res,bytes});
    }catch(err){
     files.push({path:item,ok:false,error:classifyError(err)});
    }
   }
   return text({count:files.length,okCount,totalBytes,maxTotalBytes,truncated,files});
  }
  if(typeof args.path==='string'&&args.path.trim()){
   return text(await readSingleTextFile(args.path,{offset:args.offset,length:args.length}));
  }
  throw Error('mac_read_file requires path or paths.');
 }
 if(tool==='mac_write_file'){
  const writeText=args.text!==undefined?args.text:args.content;
  if(typeof writeText!=='string')throw Error('mac_write_file requires a string "text" (or "content") parameter.');
  const createDirs=args.createDirs!==false;
  const rawTarget=abs(args.path);
  let p=await assertWritePathAllowed(rawTarget,{createDirs});
  return withPathLock([p],async()=>{
   let backup=null,mode=0o600;
   const hasExpected=typeof args.expectedSha256==='string'&&Boolean(args.expectedSha256);
   if(createDirs){
    // Check expectedSha256 on missing target BEFORE creating empty parent directories
    let exists=true;
    try{await fs.lstat(p);}catch(e){if(e.code==='ENOENT')exists=false;else throw e;}
    if(!exists&&hasExpected)throw Error('expectedSha256 was provided, but target file does not exist.');
    if(!exists){
     const parentDir=path.dirname(p);
     const missing=[];
     let cur=parentDir;
     while(true){
      try{await fs.lstat(cur);break;}catch(e){if(e.code!=='ENOENT')throw e;}
      missing.unshift(cur);
      const next=path.dirname(cur);
      if(next===cur)break;
      cur=next;
     }
     for(const dir of missing){
      await assertWritePathAllowed(dir,{createDirs:true});
      try{await fs.mkdir(dir);}catch(e){if(e.code!=='EEXIST')throw e;}
     }
     const rechecked=await assertWritePathAllowed(p,{createDirs:false});
     if(path.resolve(rechecked)!==path.resolve(p))throw Error('Path changed during directory creation.');
     p=rechecked;
    }
   }
   try{
    const stat=await fs.lstat(p);
    if(!stat.isFile())throw Error('Refusing to overwrite a symlink or non-regular file.');
    if(typeof args.expectedSha256==='string'&&args.expectedSha256){
     const curHash=createHash('sha256').update(await fs.readFile(p)).digest('hex');
     if(curHash!==args.expectedSha256)throw Error(`expectedSha256 does not match the current file (expected ${args.expectedSha256}, got ${curHash}).`);
    }
    mode=stat.mode&0o777;
    const dir=path.join(dataDir,'backups');
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    backup=path.join(dir,randomUUID());
    await fs.copyFile(p,backup);
    await fs.chmod(backup,0o600);
   }catch(e){
    if(e.code!=='ENOENT')throw e;
    if(typeof args.expectedSha256==='string'&&args.expectedSha256)throw Error('expectedSha256 was provided, but target file does not exist.');
   }
   const stage=path.join(path.dirname(p),'.private-mcp-'+randomUUID());
   const buf=Buffer.from(writeText,'utf8');
   try{await fs.writeFile(stage,buf,{mode,flag:'wx'});await fs.rename(stage,p);}finally{await fs.unlink(stage).catch(()=>{});}
   return text({path:p,bytes:buf.length,sha256:createHash('sha256').update(buf).digest('hex'),backup});
  });
 }
 if(tool==='mac_screenshot'){
  const action=args.action||'capture';
  if(action==='windows'||action==='ui_tree'){
   const res=await execNativeDesktop(helper,action,args,15000);
   return text(res);
  }
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'private-mcp-screen-'));const file=path.join(dir,'screen.png');
  try{
   const meta=await execNativeDesktop(helper,'screen',{...args,file},15000);
   const stat=await fs.stat(file);
   if(stat.size>16*1024*1024)throw Error('Screenshot exceeds 16 MiB.');
   const data=(await fs.readFile(file)).toString('base64');
   return {content:[{type:'image',mimeType:'image/png',data},{type:'text',text:JSON.stringify(meta)}]};
  }finally{await fs.rm(dir,{recursive:true,force:true});}
 }
 const native={mac_status:'status',mac_click:'click',mac_move:'move',mac_key:'key',mac_type:'type',mac_scroll:'scroll'}[tool];
 if(!native)throw Error('Unknown Mac operation.');
 if(tool==='mac_status'){
  let nativeStatus={};
  let nativeDesktopDaemon=false;
  let nativeDesktopError=null;
  const desktopHelperAvailable=Boolean(helper&&fsSync.existsSync(helper));
  try{
   const ipcStatus=await callNativeDesktopIpc({dataDir,mode:'status',args,timeoutMs:5000});
   if(ipcStatus?.available){
    nativeStatus=ipcStatus.result||{};
    nativeDesktopDaemon=true;
   }
  }catch(e){
   nativeDesktopError=e?.message||String(e);
  }
  if(!nativeDesktopDaemon&&desktopHelperAvailable){
   try{
    const r=await run(helper,[native,JSON.stringify(args)]);
    if(r.exitCode!==0)throw Error(r.stderr||r.stdout||'Mac operation failed.');
    nativeStatus=JSON.parse(r.stdout);
   }catch(e){
    if(!nativeDesktopError)nativeDesktopError=e?.message||String(e);
   }
  }
  let recentLogs=null;
  if(args?.includeLogs===true||args?.ping===true){
   const logLines=Number.isInteger(args?.logLines)?Math.max(1,Math.min(200,args.logLines)):25;
   try{
    const logPath=path.join(dataDir,'agent.log');
    const stat=await fs.stat(logPath);
    const tailBytes=Math.min(stat.size,65536);
    const fh=await fs.open(logPath,'r');
    try{
     const buf=Buffer.alloc(tailBytes);
     await fh.read(buf,0,tailBytes,Math.max(0,stat.size-tailBytes));
     const lines=buf.toString('utf8').split('\n').filter(Boolean);
     recentLogs={bytes:stat.size,lines:lines.slice(-logLines)};
    }finally{await fh.close();}
   }catch(e){recentLogs={error:e.message};}
  }
  const {nativeDaemon:_dupNativeDaemon,...cleanNativeStatus}=nativeStatus||{};
  return text({...cleanNativeStatus,nativeDesktopDaemon,...(nativeDesktopError?{nativeDesktopError}:{}),desktopHelperAvailable,desktopHelperPath:helper,axActionAvailable:fsSync.existsSync(AX_ACTION_BIN),user:os.userInfo().username,hostname:os.hostname(),home:os.homedir(),pid:process.pid,uptimeSec:Math.round(process.uptime()),agentTime:new Date().toISOString(),publicUrl:configuredPublicUrl,agentVersion:'1.2.0',accessMode:accessPolicy.mode,allowedRoots:accessPolicy.allowedRoots,writeRoots:accessPolicy.writeRoots,denyWriteRoots:accessPolicy.denyWriteRoots,denyReadRoots:accessPolicy.denyReadRoots,tempDir:resolvedTempDir,sandbox:sandbox.status(),...(recentLogs?{recentLogs}:{})});
 }
 const res=await execNativeDesktop(helper,native,args,15000);
 return text(res);
}

const sessionIdOf=(payload,context={})=>typeof payload?.chatSessionId==='string'&&payload.chatSessionId?payload.chatSessionId:typeof context?.sessionId==='string'?context.sessionId:null;

export async function execute(tool,args,helper,context={}){
 try{return await executeCore(tool,args,helper,context);}
 catch(error){return {isError:true,content:[{type:'text',text:classifyError(error)}]};}
}

async function main(){
 const cfgPath=path.join(dataDir,'agent.json');
 let rawCfg;
 try{rawCfg=await fs.readFile(cfgPath,'utf8');}
 catch(e){if(e?.code==='ENOENT')throw Error(`Agent config not found at "${cfgPath}". Run "npm run setup" first (or copy agent.example.json).`);throw e;}
 const cfg=JSON.parse(rawCfg);
 const localOnly=cfg.localOnly===true||process.env.PRIVATE_MCP_LOCAL_ONLY==='1';
 configuredPublicUrl=localOnly?null:cfg.publicUrl;
 let base=null;
 if(!localOnly){
  base=new URL(cfg.publicUrl);
  if(base.protocol!=='https:'||base.pathname!=='/'||!cfg.macAgentKey||cfg.macAgentKey.length<43)throw Error('Invalid agent configuration.');
 }
 const applyCfg=c=>{
  configureAccessPolicy({mode:c.macAccessMode||'restricted',allowedRoots:Array.isArray(c.macAllowedRoots)&&c.macAllowedRoots.length?c.macAllowedRoots:[os.homedir()],writeRoots:Array.isArray(c.macWriteRoots)&&c.macWriteRoots.length?c.macWriteRoots:undefined,denyWriteRoots:Array.isArray(c.macDenyWriteRoots)?c.macDenyWriteRoots:[],denyReadRoots:Array.isArray(c.macDenyReadRoots)?c.macDenyReadRoots:[],commandDenyPatterns:Array.isArray(c.macCommandDenyPatterns)?c.macCommandDenyPatterns:[],sandboxMode:c.macSandboxMode||'sandbox-exec',sandboxNetwork:c.macSandboxNetwork||'allow',allowKeychainRead:c.macAllowKeychainRead===true,sandboxImage:c.macSandboxImage||'node:22-alpine'});
 };
 applyCfg(cfg);
 let cfgWatcher=null,cfgReloadTimer=null;
 try{
  cfgWatcher=fsSync.watch(cfgPath,()=>{
   clearTimeout(cfgReloadTimer);
   cfgReloadTimer=setTimeout(async()=>{
    try{
     const next=JSON.parse(await fs.readFile(cfgPath,'utf8'));
     applyCfg(next);
     console.log('Private MCP hot-reloaded agent.json policy.');
    }catch(e){console.error('Hot-reload agent.json failed:',e.message);}
   },500);
  });
  cfgWatcher.unref?.();
 }catch{}
 // Async startup hygiene: prune old backups (>100 files or >14 days) & dead blender-bridge-* dirs
 setTimeout(async()=>{
  try{
   const backupDir=path.join(dataDir,'backups');
   const names=await fs.readdir(backupDir).catch(()=>[]);
   const stats=await Promise.all(names.map(async n=>{
    const p=path.join(backupDir,n);
    try{const s=await fs.stat(p);return s.isFile()?{p,mtime:s.mtimeMs}:null;}catch{return null;}
   }));
   const files=stats.filter(Boolean).sort((a,b)=>b.mtime-a.mtime);
   const cutoff=Date.now()-14*24*60*60*1000;
   let pruned=0;
   for(let i=0;i<files.length;i++){
    if(i>=100||files[i].mtime<cutoff){await fs.unlink(files[i].p).catch(()=>{});pruned++;}
   }
   const entries=await fs.readdir(dataDir,{withFileTypes:true}).catch(()=>[]);
   let orphanBridges=0;
   for(const e of entries){
    if(!e.isDirectory())continue;
    const m=e.name.match(/^blender-bridge-(\d+)$/);
    if(!m)continue;
    const pid=Number(m[1]);
    let alive=false;
    try{process.kill(pid,0);alive=true;}catch(err){if(err?.code==='EPERM')alive=true;}
    if(!alive){await fs.rm(path.join(dataDir,e.name),{recursive:true,force:true}).catch(()=>{});orphanBridges++;}
   }
   if(pruned||orphanBridges)console.log(`Private MCP maintenance: pruned ${pruned} old backups, ${orphanBridges} orphan blender dirs.`);
  }catch(e){console.error('Startup maintenance failed:',e.message);}
 },2000).unref?.();
 const helper=process.env.PRIVATE_MCP_DESKTOP_HELPER||path.join(dataDir,'Private MCP Desktop.app/Contents/MacOS/private-mcp-desktop');
 const headers=cfg.macAgentKey?{Authorization:'Bearer '+cfg.macAgentKey,'Content-Type':'application/json'}:{};
 let localIpc=null;
 try{
  localIpc=await startLocalIpcServer({dataDir,execute:(tool,args,context)=>execute(tool,args,helper,context)});
  console.log('Private MCP local Unix Socket IPC ready:',localIpc.sockPath);
 }catch(e){console.error('Failed to start local IPC server:',e.message);}
 let stopping=false;
 const stop=()=>{stopping=true;clearTimeout(cfgReloadTimer);try{cfgWatcher?.close();}catch{}localIpc?.close();macBrowserService.closeSync();processManager.closeAll();for(const child of activeChildren)try{process.kill(-child.pid,'SIGKILL');}catch{}process.exit(0);};
 process.on('SIGTERM',stop);process.on('SIGINT',stop);
 // A launchd restart can terminate the menu app before its child. Never keep
 // accepting Mac operations after that controlling app has disappeared.
 const parent=process.ppid;
 const parentCheck=setInterval(()=>{if(process.ppid!==parent)stop();},1000);parentCheck.unref();
 if(localOnly){
  console.log('Private MCP running in localOnly mode (remote gateway disabled).');
  await new Promise(()=>{});
  return;
 }
 if(cfg.transport==='websocket'){
  const {runWebSocketAgent}=await import('./mac-ws-client.mjs');
  await runWebSocketAgent({url:cfg.publicUrl,key:cfg.macAgentKey,execute:(tool,args,context)=>execute(tool,args,helper,context),statePath:path.join(dataDir,'ws-client-state.json')});return;
 }
 console.log('Private MCP agent ready; desktop-user permissions only.');
 const delivery=createAgentDeliveryState({path:path.join(dataDir,'ws-client-state.json')});
 await delivery.recoverInterrupted();
 const deliverResult=async(id,entry)=>{
  for(let attempt=0;attempt<3;attempt++){
   try{
    const post=await fetch(new URL('/agent/result',base),{method:'POST',headers,body:JSON.stringify({id,result:entry.result,metrics:entry.metrics}),signal:AbortSignal.timeout(30000)});
    await post.arrayBuffer();
    if(post.ok||post.status===410){await delivery.ack(id);return true;}
    throw Error('result HTTP '+post.status);
   }catch(e){
    if(attempt===2)console.error('Result delivery failed; operation may have completed.');
    else await new Promise(r=>setTimeout(r,1000));
   }
  }
  return false;
 };
 for(const[id,entry]of await delivery.pendingEntries())await deliverResult(id,entry);
 while(!stopping){
  try{
   const r=await fetch(new URL('/agent/poll',base),{method:'POST',headers,signal:AbortSignal.timeout(30000)});
   if(r.status===204)continue;if(!r.ok){await r.arrayBuffer();throw Error('poll HTTP '+r.status);}
   const task=await r.json(),receivedAt=performance.now();if(!task.id||!task.args)continue;
   const begun=await delivery.begin(task.id);
   if(!begun.execute){if(begun.pending)await deliverResult(task.id,begun.pending);continue;}
   let result;
   if(task.deadline<Date.now())result={isError:true,content:[{type:'text',text:'Task expired before execution; no operation was dispatched.'}]};
   else{
    const started=await fetch(new URL('/agent/started',base),{method:'POST',headers,body:JSON.stringify({id:task.id}),signal:AbortSignal.timeout(30000)});
    await started.arrayBuffer();
    if(started.status!==200)result={isError:true,content:[{type:'text',text:'Gateway did not confirm execution start; no operation was dispatched.'}]};
    else try{result=await execute(task.tool,task.args,helper,{sessionId:task.sessionId});}catch(e){result={isError:true,content:[{type:'text',text:e.message}]};}
   }
   const metrics={executeMs:Math.round((performance.now()-receivedAt)*100)/100,localQueueMs:0};
   let entry;
   try{entry=await delivery.complete(task.id,result,metrics);}catch(e){console.error('Result persistence failed: '+e.message);entry={result,metrics};}
   await deliverResult(task.id,entry);
   console.log(new Date().toISOString(),task.tool,result.isError?'error':'completed');
  }catch(e){console.error(new Date().toISOString(),e.message);await new Promise(r=>setTimeout(r,3000));}
 }
}
const canonicalPath=p=>{try{return fsSync.realpathSync(p);}catch{return path.resolve(p);}};
if(process.argv[1]&&pathToFileURL(canonicalPath(process.argv[1])).href===import.meta.url)main().catch(e=>{console.error(e.message);process.exitCode=1;});
