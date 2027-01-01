#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { imagePath, statusPath } from './mess-reads.js';

// @relation(RF-SW-NOC-032, scope=range_start, role=Implementation)
const usage = `mess-send-image [--origin ORIGIN] [--pat-file FILE] --room ROOM_ID --file FILE [--operation-id ID]
mess-send-image [--origin ORIGIN] [--pat-file FILE] --status ID`;

async function readLocal(path, limit, secret = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (secret ? constants.O_NOFOLLOW : 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > limit ||
        (secret && (info.uid !== process.getuid() || info.mode & 0o077))) throw new Error();
    const data = Buffer.alloc(info.size + 1);
    let pos = 0;
    while (pos < data.length) {
      const {bytesRead} = await file.read(data,pos,data.length-pos);
      if (!bytesRead) break;
      pos += bytesRead;
    }
    if (pos !== info.size) throw new Error();
    return data.subarray(0,pos);
  } finally { await file.close(); }
}

async function run() {
  const string = {type:'string'};
  const {values:v, tokens} = parseArgs({tokens:true, options:{origin:string, 'pat-file':string, room:string, file:string,
    'operation-id':string, status:string, help:{type:'boolean'}}});
  if (v.help) return console.log(usage);
  // parseArgs normally takes the last value. Never silently retarget a send.
  const names = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (new Set(names).size !== names.length) throw new Error();
  const lookup = v.status !== undefined;
  const operationId = v.status ?? v['operation-id'] ?? `${Date.now()}-${randomUUID()}`;
  const origin = v.origin ?? 'http://127.0.0.1:8000';
  const url = new URL(origin);
  if (origin !== url.origin || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) ||
      !/^\d{13}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId) ||
      (lookup ? v.room !== undefined || v.file !== undefined || v['operation-id'] !== undefined :
        !v.file || !/^![^\s/]{1,500}$/u.test(v.room ?? ''))) throw new Error();
  const headers = {Origin:origin};
  if (v['pat-file'] !== undefined) {
    const pat = (await readLocal(v['pat-file'],1024,true)).toString().trim();
    if (!/^rfn_[a-f0-9]{64}$/.test(pat)) throw new Error();
    headers.Authorization = `Bearer ${pat}`;
  }
  const options = {headers, redirect:'error', signal:AbortSignal.timeout(60000)};
  if (!lookup) {
    const image = (await readLocal(v.file,8388608)).toString('base64');
    headers['Content-Type'] = 'application/json';
    headers['X-RefAInery-Request'] = 'mess-send-image';
    options.method = 'POST';
    options.body = JSON.stringify({id:v.room,operationId,image});
    console.error(`Operation: ${operationId}`);
  }
  const path = lookup ? `${statusPath}?operationId=${operationId}` : imagePath;
  try {
    const response = await fetch(origin+path,options);
    if (!response.ok) {
      console.error(`NOC returned HTTP ${response.status}.`);
      if (response.status >= 500) throw new Error();
      process.exitCode = 1;
      return;
    }
    const receipt = await response.json();
    const {status,id,eventId} = receipt;
    if (receipt.operationId !== operationId || (!lookup && id !== v.room) ||
        !['matrix-accepted','failed','pending','unknown'].includes(status) ||
        (status === 'matrix-accepted' && !/^\$\S{1,499}$/u.test(eventId ?? ''))) throw new Error();
    console.log(JSON.stringify({operationId,id,status,eventId}));
    if (status === 'unknown' || status === 'pending') throw new Error();
    if (status === 'failed') process.exitCode = 1;
  } catch {
    console.error(`Outcome not confirmed. Check on the same NOC with the same credentials: mess-send-image --status ${operationId}`);
    process.exitCode = 2;
  }
}

run().catch(() => {
  console.error(`Invalid options or local input. Use a regular image file (1 byte to 8 MiB) and a private PAT file if needed.\n${usage}`);
  process.exitCode = 1;
});
// @relation(RF-SW-NOC-032, scope=range_end)
