import { Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccountRole } from '@prisma/client';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { decrypt, encrypt } from '../common/crypto.util';

const DAY_MS = 24 * 60 * 60 * 1000;
const archiveId = /^\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Both clocks start at the original upload. Retaining evidence never renews a submission.
export const hoursApprovalExpiresAt = (id:string) => Number(id.slice(0,13)) + DAY_MS;
export const hoursFileExpiresAt = (id:string) => Number(id.slice(0,13)) + 15 * DAY_MS;
type FileUser = Pick<JwtUser,'id'|'roles'>;
const missing = () => new NotFoundException('This file is unavailable or has expired.');
type ReviewMeta = {
  id:string; ownerId:string; taskTypeId:string; uploader:string;
  name:string; kind:'Weekly and special'|'Special dates'|'Multi-brand'|'Single brand'|'Weekly'|'Weekly merchant'|'Merchant'; size:number;
};

// Review copies are independent of the worker queue and of the temp upload cleanup.
// Authenticate both the file and the index, and keep the original bytes in binary form.
@Injectable()
export class HoursReviewService implements OnModuleInit, OnModuleDestroy {
  private readonly dir = join(process.cwd(),'uploads','.hours-review');
  private readonly logger = new Logger(HoursReviewService.name);
  private timer?:NodeJS.Timeout;
  constructor(private config:ConfigService) {}

  onModuleInit() {
    // The local preview instance runs with integration schedules disabled.
    const sweep = ()=>void this.purge().catch(()=>this.logger.warn('Could not purge expired hours review copies.'));
    sweep();
    this.timer = setInterval(sweep,60000);
    this.timer.unref();
  }

  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  private async entries() {
    try { return await readdir(this.dir,{withFileTypes:true}); }
    catch(error) {
      if ((error as NodeJS.ErrnoException).code==='ENOENT') return [];
      throw error;
    }
  }

  private get key() { return this.config.getOrThrow<string>('APP_SECRET_ENCRYPTION_KEY'); }

  private archivePath(id:string) {
    if (typeof id !== 'string' || !archiveId.test(id) || basename(id) !== id) throw missing();
    return join(this.dir, '.' + basename(id));
  }

  async available(id:string) {
    if (typeof id !== 'string' || !archiveId.test(id) || hoursFileExpiresAt(id)<=Date.now()) return false;
    const path = this.archivePath(id);
    try {
      const [index,body]=await Promise.all([lstat(path+'.meta'),lstat(path+'.bin')]);
      return index.isFile() && body.isFile() && hoursFileExpiresAt(id)>Date.now();
    } catch { return false; }
  }

  async purge(now=Date.now()) {
    for (const entry of await this.entries()) {
      if (!entry.isFile() || !entry.name.startsWith('.')) continue;
      const [id,ext,...other] = entry.name.slice(1).split('.');
      if (other.length || !['bin','meta'].includes(ext) || !archiveId.test(id) || hoursFileExpiresAt(id)>now) continue;
      await unlink(join(this.dir,entry.name)).catch(error=>{
        if (error.code!=='ENOENT') this.logger.warn('Could not remove an expired schedule review copy.');
      });
    }
  }

  async save(taskTypeId:string,user:JwtUser,kind:ReviewMeta['kind'],filename:string,bytes:Buffer) {
    const id = Date.now()+'-'+randomUUID();
    const name = filename.replace(/[/\\\x00-\x1f\x7f]/g,'_').replace(/\.xlsx$/i,'').slice(0,180)+'.xlsx';
    const meta:ReviewMeta = {id,taskTypeId,ownerId:user.id,uploader:user.email,name,kind,size:bytes.length};
    const path = this.archivePath(id);
    let saved = false;
    try {
      await mkdir(this.dir,{recursive:true,mode:0o700});
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm',Buffer.from(this.key,'hex'),iv);
      cipher.setAAD(Buffer.from(id));
      const encrypted = Buffer.concat([iv,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
      const options = {mode:0o600,flag:'wx'};
      await writeFile(path+'.bin',encrypted,options);
      saved = true;
      await writeFile(path+'.meta',encrypt(JSON.stringify(meta),this.key),options);
      return id;
    } catch {
      if (saved) await unlink(path+'.bin').catch(()=>undefined);
      throw new ServiceUnavailableException('Could not save the review copy. Upload the workbook again.');
    }
  }

  private async allowed(id:string,typeId:string,user:FileUser,ownerOnly=false) {
    if (!archiveId.test(id) || hoursFileExpiresAt(id)<=Date.now()) return null;
    try {
      const raw = await readFile(this.archivePath(id)+'.meta','utf8');
      const meta:ReviewMeta = JSON.parse(decrypt(raw,this.key));
      const admin = user.roles.some(r=>r===AccountRole.admin || r===AccountRole.super_admin);
      if (meta.id!==id || meta.taskTypeId!==typeId || ((ownerOnly || !admin) && meta.ownerId!==user.id)) return null;
      const {name,kind,uploader,size}=meta;
      return {id,name,kind,uploader,size,uploadedAt:Number(id.slice(0,13)),expiresAt:hoursFileExpiresAt(id)};
    } catch { return null; }
  }

  async list(typeId:string,user:JwtUser) {
    const all = await this.entries();
    const bodies = new Set(all.filter(f=>f.isFile() && f.name.endsWith('.bin')).map(f=>f.name));
    const files = [];
    for (const entry of all) {
      if (!entry.isFile() || !entry.name.startsWith('.') || !entry.name.endsWith('.meta')) continue;
      if (!bodies.has(entry.name.slice(0,-5)+'.bin')) continue;
      const item = await this.allowed(entry.name.slice(1,-5),typeId,user);
      if (item) files.push(item);
    }
    return files.sort((a,b)=>b.uploadedAt-a.uploadedAt);
  }

  async download(id:string,typeId:string,user:FileUser,ownerOnly=false) {
    // Point lookups avoid listing the entire 15-day archive for every request detail.
    if (!await this.available(id)) throw missing();
    const meta = await this.allowed(id,typeId,user,ownerOnly);
    if (!meta) throw missing();
    try {
      const data = await readFile(this.archivePath(id)+'.bin');
      const cipher = createDecipheriv('aes-256-gcm',Buffer.from(this.key,'hex'),data.subarray(0,12));
      cipher.setAAD(Buffer.from(id));
      cipher.setAuthTag(data.subarray(-16));
      const bytes = Buffer.concat([cipher.update(data.subarray(12,-16)),cipher.final()]);
      if (meta.expiresAt<=Date.now()) throw missing();
      return {name:meta.name,bytes};
    } catch { throw missing(); }
  }
}
