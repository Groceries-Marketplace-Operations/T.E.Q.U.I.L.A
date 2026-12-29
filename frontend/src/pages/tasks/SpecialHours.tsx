import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useHoursApprovalAccess } from './useHoursApprovalAccess';
import client from '../../api/client';
import { hoursGuide } from './hours-guide';
import { useHoursUi } from './hours-ui';
import { HoursCoverage, HoursDetails, type Group } from './HoursDetails';
import { HoursCalendar } from './HoursCalendar';
import { HoursTemplatePicker } from './HoursTemplatePicker';
import { HoursTiming } from './HoursTiming';
import { executionTime, initialTiming, type When } from './hours-time';
import './special-hours.css';

import './hours-workspace.css';

type SkippedShop = {cell:string; shopId:string};
type Preview = {
  groups: Group[]; issues: {cell:string; message:string}[]; errors:number; ignored:number;
  skippedShops?: SkippedShop[];
  reviewId:string|null; simulation:boolean; scheduleAt:string|null; timeZone:string|null;
  confirmation:string|null; live:boolean; merchant:boolean;
};
type Result = {approval: {id:string; status:'pending'|'direct'; createdAt:string}; simulation:boolean; tasks:Array<{id:string}>};
const approvalInbox = '/tasks/hours-approvals';
const PAGE = 40;
async function message(error: unknown) {
  const data = (error as {response?:{data?: Blob | {message?: string | string[]}}}).response?.data;
  try {
    const detail:unknown = data instanceof Blob ? JSON.parse(await data.text()).message : data?.message;
    if (typeof detail==='string' && detail) return detail;
    if (Array.isArray(detail) && typeof detail[0]==='string') return detail[0] as string;
  } catch { return 'Could not download the template.'; }
  return error instanceof Error && error.message==='Network Error' ? 'Network Error' : 'Could not process the file.';
}

type ReviewFile = {id:string;name:string;uploader:string;kind:string;size:number;uploadedAt:number;expiresAt:number};


async function downloadFile(path:string,name:string,body?:unknown) {
  const {data}=body ? await client.post<Blob>(path,body,{responseType:'blob'}) : await client.get<Blob>(path,{responseType:'blob'});
  const link=document.createElement('a');
  const url=URL.createObjectURL(data);
  link.href=url;link.download=name;link.click();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}

export function HoursGuides({taskTypeId}:{taskTypeId:string}) {
  const {t}=useHoursUi();
  const [busy,setBusy]=useState('');
  const [failed,setFailed]=useState(false);
  async function getGuide(lang:'en'|'es') {
    setBusy(lang);
    setFailed(false);
    try {
      await downloadFile('/tasks/special-hours/'+taskTypeId+'/guide/'+lang,
        lang==='en'?'Tequila-Business-Hours-Guide.pdf':'Tequila-Guia-de-horarios.pdf');
    } catch {
      setFailed(true);
    } finally { setBusy(''); }
  }
  return <div className="hours-guides">
    <span>{t('Comparison guide (PDF)')}</span>
    {(['en','es'] as const).map(code=><button className="btn btn-ghost" type="button" key={code}
      onClick={()=>getGuide(code)} disabled={!!busy}>
      {busy===code?t('Downloading…'):<span lang={code}>{code==='en'?'English':'Español'}</span>}
    </button>)}
    {failed && <span role="alert">{t('Could not download the guide. Please try again.')}</span>}
  </div>;
}

type BrandExample = {key:string;label:string};

function BrandExamples({base}:{base:string}) {
  const {t}=useHoursUi();
  const [open,setOpen]=useState(false);
  const [files,setFiles]=useState<BrandExample[]>();
  const [error,setError]=useState<{brand?:string}>();
  const [busy,setBusy]=useState('');
  useEffect(()=>{
    if (!open) return;
    const request=new AbortController();
    client.get<BrandExample[]>(base+'/examples',{signal:request.signal}).then(({data})=>{
      if (!request.signal.aborted) setFiles(data);
    }).catch(()=>{
      if (!request.signal.aborted) setError({});
    });
    return ()=>request.abort();
  },[open,base]);

  async function download({key,label}:BrandExample) {
    setBusy(key);setError(undefined);
    try {
      await downloadFile(base+'/examples/'+encodeURIComponent(key),'Tequila-Example-'+key+'.xlsx');
    } catch {
      setError({brand:label});
    } finally {setBusy('');}
  }

  return <details className="hours-brand-examples" onToggle={e=>{
    setOpen(e.currentTarget.open);setError(undefined);setFiles(undefined);
  }}>
    <summary>{t('Download examples by brand')}</summary>
    {open && <div aria-live="polite">
      {error && <p role="alert">{error.brand
        ? t('Could not download the example for {brand}. Try again or check your access to this brand.',{brand:error.brand})
        : t('Could not load the examples. Close and reopen this section to try again.')}</p>}
      {!files && !error && <p>{t('Loading examples…')}</p>}
      {files?.length===0 && <p>{t('No examples are available for the brands you can access.')}</p>}
      {!!files?.length && <>
        <p>{t('Hours contains real schedules for three stores, retrieved from DiDi on December 15, 2026. Upload to preview. Only submit if you intend to replace the schedules.')}</p>
        <div className="hours-example-links">
          {files.map(item=><button type="button" key={item.key} className="btn btn-ghost"
            aria-label={t('Download example for {brand}',{brand:item.label})} disabled={!!busy} onClick={()=>download(item)}>
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg>
            {busy===item.key?t('Downloading…'):item.label}
          </button>)}
        </div>
      </>}
    </div>}
  </details>;
}

export function HoursReviewFiles({taskTypeId,revision}:{taskTypeId:string;revision?:unknown}) {
  const {t,locale}=useHoursUi();
  const localTime = (ms:number)=>new Date(ms).toLocaleString(locale,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
  const [open,setOpen]=useState(false);
  const [refresh,setRefresh]=useState(0);
  const [loaded,setLoaded]=useState<{revision:unknown;refresh:number;rows:ReviewFile[];failed:boolean}>();
  const loading=!loaded||loaded.revision!==revision||loaded.refresh!==refresh;
  const files=loading?[]:loaded.rows;
  const [error,setError]=useState('');
  const [busy,setBusy]=useState('');
  const base='/tasks/special-hours/'+taskTypeId+'/reviews';
  useEffect(()=>{
    if (!open) return;
    let active=true;
    client.get<ReviewFile[]>(base).then(r=>{if (active) setLoaded({revision,refresh,rows:r.data,failed:false});})
      .catch(()=>{if (active) setLoaded({revision,refresh,rows:[],failed:true});});
    const timer=window.setInterval(()=>setLoaded(previous=>previous&&{...previous,rows:previous.rows.filter(f=>f.expiresAt>Date.now())}),30000);
    return ()=>{active=false;window.clearInterval(timer);};
  },[open,base,refresh,revision]);
  const download=async (item:ReviewFile)=>{
    setBusy(item.id);setError('');
    try {
      await downloadFile(base+'/'+item.id,item.name);
    } catch (e) {setError(await message(e));} finally {setBusy('');}
  };
  return <div className="hours-safety">
    <details className="hours-reviews" onToggle={e=>{setOpen(e.currentTarget.open);setError("");if(!e.currentTarget.open)setLoaded(undefined);}}>
      <summary>{t('Hours file history · 15 days')}</summary>
      {open && <>
        <div className="hours-link">
          <span>{t('Valid uploads are available for 15 days, including previews. Check the task for the update result.')}</span>
          <button type="button" className="btn btn-ghost" disabled={loading} onClick={()=>{setError("");setRefresh(n=>n+1);}}>{t('Refresh')}</button>
        </div>
        {error && <p role="alert">{t(error)}</p>}
        {loading ? <p>{t('Loading files…')}</p> : loaded.failed?<p role="alert">{t('Could not load the recent files. Try refreshing.')}</p> : !files.length && !error ? <p>{t('No files in the last 15 days.')}</p> : files.length>0 &&
          <div className="hours-table">
            <table aria-label={t('Recent hours files')}><thead><tr><th>{t('File')}</th><th>{t('Uploaded by')}</th><th>{t('Uploaded')}</th><th>{t('Expires')}</th><th>{t('Original')}</th></tr></thead>
              <tbody>{files.map(f=><tr key={f.id}>
                <td>{f.name}<small>{t(f.kind)} · {Math.ceil(f.size/1024).toLocaleString(locale)} KB</small></td>
                <td>{f.uploader}</td><td>{localTime(f.uploadedAt)}</td><td>{localTime(f.expiresAt)}</td>
                <td><button type="button" className="btn btn-ghost" disabled={!!busy} onClick={()=>download(f)}>{busy===f.id?t('Downloading…'):t('Download')}</button></td>
              </tr>)}</tbody>
            </table>
          </div>}
      </>}
    </details>
  </div>;
}

function HoursExamples() {
  const {t,lang}=useHoursUi();
  const examples=hoursGuide(lang);
  const [selected,setSelected] = useState(-1);
  const group = selected===-1?{title:t('Completed example'),tip:'',note:'',rows:examples.complete}:examples.groups[selected];
  const updates = selected===examples.groups.length;
  return <section className="card hours-example">
    <h2>{t('Examples')} <small>{t('Fictional stores')}</small></h2>
    <div className="hours-cases" role="group" aria-label={t('Example categories')}>
      <button type="button" aria-pressed={selected===-1} onClick={()=>setSelected(-1)}>{t('Completed example')}</button>
      {[...examples.groups.map(g=>g.label),t('Replacing hours'),t('Common errors')].map((label,i)=>
        <button key={label} type="button" aria-pressed={selected===i} onClick={()=>setSelected(i)}>{label}</button>
      )}
    </div>
    <div aria-live="polite">
      {group ? <>
        {selected!==-1 && <><h3>{group.title}</h3><p>{group.tip}</p></>}
        <div className="hours-table"><table aria-label={group.title}>
          <thead><tr>{examples.headers.map(h=><th key={h}>{h}</th>)}</tr></thead>
          <tbody>{group.rows.map((row,i)=>
            <tr key={i}>{row.map((v,j)=>
              <td key={j} className={v==='CLOSED'?'closed':v==='ALL'?'hours-exception':j===6&&v.includes(',')?'hours-split':''}>
                {j===6 && v.includes(',') ? v.split(',').map((shift,index)=>
                  <span key={shift}>{index>0 && <>,<wbr/></>}{shift}</span>) : v}
              </td>)}
            </tr>)}</tbody>
        </table></div>
        {group.note && <p>{group.note}</p>}
      </> : <>
        <h3>{updates?t('How updates replace previous hours'):t('Common errors and fixes')}</h3>
        <dl className="hours-fixes">{(updates ? examples.updates : examples.errors).map(([label,fix])=>
          <div key={label}><dt>{label}</dt><dd>{fix}</dd></div>)}</dl>
      </>}
    </div>
    {selected!==-1 && <div className="hours-guide">
      <span><b>ALL</b> {t('Use Brand Name or Brand ID')}</span>
      <span><b>{t('One day')}</b> {t('Leave column G blank')}</span>
      <span><b>{t('Two shifts')}</b> {t('Use columns H and I')}</span>
    </div>}
  </section>;
}

function SkippedShops({rows,empty}:{rows:SkippedShop[];empty:boolean}) {
  const {t}=useHoursUi();
  const [search,setSearch]=useState('');
  const [page,setPage]=useState(0);
  const matches=useMemo(()=>{
    const query=search.trim().toUpperCase();
    return query?rows.filter(row=>row.shopId.includes(query) || row.cell===query):rows;
  },[rows,search]);
  return <aside className="hours-notice hours-skipped" aria-label={t('Skipped rows')}>
    <strong>{t(rows.length===1?'{n} row skipped.':'{n} rows skipped.',{n:rows.length})}</strong>{' '}
    {rows.length===1?t('Tequila could not find this Shop ID.'):t('Tequila could not find the Shop IDs in these rows.')}
    {empty && <p>{t('There are no changes to send. Check the Shop IDs and upload the corrected file.')}</p>}
    <details open={rows.length<=3}>
      <summary>{t('Review skipped Shop IDs')}</summary>
      {rows.length>PAGE && <input className="form-input" type="search" aria-label={t('Search skipped Shop IDs or cells')}
        placeholder={t('Search by Shop ID or cell')} value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}}/>}
      <div className="hours-table">
        <table aria-label={t('Skipped Shop IDs')}>
          <thead><tr><th scope="col">{t('Excel cell')}</th><th scope="col">{t('Shop ID')}</th></tr></thead>
          <tbody>{matches.slice(page*PAGE,(page+1)*PAGE).map(row=>
            <tr key={row.cell}><td>{row.cell}</td><td>{row.shopId}</td></tr>)}
            {!matches.length && <tr><td colSpan={2}>{t('No matching rows')}</td></tr>}
          </tbody>
        </table>
      </div>
      {matches.length>PAGE && <div className="hours-pager">
        <button type="button" className="btn btn-ghost" disabled={!page} onClick={()=>setPage(page-1)}>{t('Previous')}</button>
        <span>{t('Page {n} of {total}',{n:page+1,total:Math.ceil(matches.length/PAGE)})}</span>
        <button type="button" className="btn btn-ghost" disabled={(page+1)*PAGE>=matches.length} onClick={()=>setPage(page+1)}>{t('Next')}</button>
      </div>}
    </details>
  </aside>;
}

function Impact({groups}:{groups:Group[]}) {
  const {t}=useHoursUi();
  const totals=useMemo(()=>{
    const brands=new Set<string>(),weekly=new Set<string>(),dates=new Set<string>();
    for(const group of groups){
      brands.add(group.brandId);
      for(const shop of group.shops)(group.weekly?weekly:dates).add(shop.shopId);
    }
    return [['Brands',brands.size],['Stores',new Set([...weekly,...dates]).size],
      ['Stores with permanent hours',weekly.size],['Stores with special dates',dates.size]] as const;
  },[groups]);
  return <div className="hours-metrics hp-totals">
    {totals.map(([label,value])=><span key={label}>{t(label)}<strong>{t('{n}',{n:value})}</strong></span>)}
  </div>;
}

export default function SpecialHours({taskTypeId}:{taskTypeId:string}) {
  const {t,lang}=useHoursUi();
  const navigate=useNavigate();
  const queryClient=useQueryClient();
  const access=useHoursApprovalAccess();
  const approvalRequired=access.data?.approvalRequired!==false;
  const approvalMode=approvalRequired?'review':'direct';
  const canRequest=access.isSuccess && access.data.canSubmit && (!approvalRequired || access.data.hasReviewer);
  const examples=hoursGuide(lang);
  const base='/tasks/special-hours/'+taskTypeId;
  const picker=useRef<HTMLInputElement>(null);
  const [busy,setBusy] = useState('');
  const [error,setError] = useState('');
  const [file,setFile] = useState<File>();
  const [original,setOriginal] = useState<Preview>();
  const [agreedMode,setAgreedMode]=useState<typeof approvalMode|null>(null);
  const consent=agreedMode===approvalMode;
  const [when,setWhen]=useState(initialTiming);
  const [timed,setTimed]=useState<Preview>();
  const [timingError,setTimingError]=useState('');
  const [now,setNow]=useState(()=>Date.now());
  const anchor=useRef<HTMLElement>(null);
  const instant=useMemo(()=>when.later?executionTime(when):null,[when]);
  const validTime=!!instant&&Date.parse(instant)>now;
  const preview=timed??original;
  const active=when.later?timed:original;
  const hasRows=original&&!original.errors&&original.groups.length>0;
  const timeIssues=when.later?[
    ...(!when.date||!when.time?[]:!instant?[t('This local time is ambiguous or unavailable. Choose another time.')]:
      !validTime?[t('Choose a future date and time.')]:timingError?[t(timingError)]:[]),
    ...(timed?.issues??[]).map(i=>(i.cell==='Schedule'?'':i.cell+' · ')+t(i.message)),
  ]:[];
  const allowed=canRequest && active?.reviewId && active.confirmation && (active.live||active.simulation)&&!active.errors&&
    (!when.later||(validTime&&active.scheduleAt===instant&&active.timeZone===when.zone));

  useEffect(()=>{if(original)anchor.current?.scrollIntoView({block:'start'});},[original]);
  useEffect(()=>{
    if(!instant||!original?.reviewId)return;
    const ctrl=new AbortController();
    const expiredTimer=setInterval(()=>{
      if(Date.parse(instant)<=Date.now()){setNow(Date.now());setAgreedMode(null);clearInterval(expiredTimer);}
    },1000);
    const timer=setTimeout(async()=>{
      if(Date.parse(instant)<=Date.now())return;
      try {
        const {data}=await client.post<Preview>(base+'/reviews/'+original.reviewId+'/timing',
          {scheduleAt:instant,timeZone:when.zone},{signal:ctrl.signal});
        if(!ctrl.signal.aborted&&data.reviewId===original.reviewId)setTimed(data);
      } catch(e){
        const reason=await message(e);
        if(!ctrl.signal.aborted)setTimingError(reason);
      }
    },400);
    return ()=>{clearTimeout(timer);clearInterval(expiredTimer);ctrl.abort();};
  },[base,original,instant,when.zone]);

  function changeTime(next:When) {
    setAgreedMode(null);setWhen(next);setTimed(undefined);setNow(Date.now());setTimingError('');setError('');
  }
  function clear(){
    changeTime(initialTiming);setOriginal(undefined);setFile(undefined);
  }
  async function download(body:unknown) {
    if (busy) return;
    setBusy('download');setError('');
    try {
      await downloadFile(base+'/template','Tequila-Business-Hours.xlsx',body);
    } catch (e) {setError(await message(e));} finally {setBusy('');}
  }

  async function review(next: File) {
    if (busy) return;
    clear();setFile(next);
    if (!/\.xlsx$/i.test(next.name) || next.size>5*1024*1024) {
      setError('Choose an .xlsx file up to 5 MB.'); return;
    }
    setBusy('review');
    try {
      const form = new FormData();form.append('file',next);
      setOriginal((await client.post<Preview>(base+'/preview',form)).data);
    } catch(e) {setError(await message(e));} finally {setBusy('');}
  }

  async function submit() {
    if (busy || !file || !consent || !allowed || !active?.confirmation || !active.reviewId) return;
    if (when.later && (!instant||Date.parse(instant)<=Date.now())) {changeTime(when);return;}
    setBusy('confirm');setError('');
    try {
      const form = new FormData();form.append('file',file);form.append('confirmation',active.confirmation);
      form.append('reviewId',active.reviewId);
      form.append('approvalMode',approvalMode);
      if(when.later&&instant){form.append('scheduleAt',instant);form.append('timeZone',when.zone);}
      const {data}=await client.post<Result>(base+'/confirm',form);
      void queryClient.invalidateQueries({queryKey:['hours-approvals']});
      void queryClient.invalidateQueries({queryKey:['hours-approval-access']});
      if (!data.approval?.id) {
        setAgreedMode(null);
        setError('Check My requests before submitting again.');
        return;
      }
      navigate(approvalInbox+'?request='+encodeURIComponent(data.approval.id));
    } catch(e) {
      const reason=await message(e);
      setError(reason==='Network Error' || /^timeout of \d+ms exceeded$/i.test(reason)
        ? 'Check My requests before submitting again.' : reason);
      setAgreedMode(null);
      void access.refetch();
    } finally {setBusy('');}
  }

  return <div className="hours-panel">
    <header className="hours-header">
      <div>
        <h1>{t('🧪 Business Hours Update')}</h1>
        <p>{t('Use the same Excel file for every brand and store. You can share it directly with merchants.')}</p>
      </div>
      <Link to={approvalInbox+'?mine=true'} className="btn btn-ghost">{t('My requests')}</Link>
    </header>
    <div className="hours-notice hp-approval" role="status">
      <strong>{t(!access.isSuccess ? 'Request settings' : approvalRequired ? 'Approval required' : 'Direct submission')}</strong>
      {access.isPending ? t('Checking access…') : access.isError ?
        t('Could not check approval access. Try again before submitting.')
        : !access.data.canSubmit ? t('Ask a super administrator for access to submit hours requests.')
        : !approvalRequired ? t('Confirming creates the tasks without review. You can track them in My requests.')
        : !access.data.hasReviewer ? t('You can check your Excel file. A super administrator must assign a reviewer other than you before you can submit it.')
        : t('Another authorized person must approve your request before Tequila creates any tasks.')}
      {approvalRequired && access.data?.canManage && !access.data.hasReviewer &&
        <Link to={approvalInbox+'?people=true'}>{t('Manage reviewers')}</Link>}
      {!canRequest && !access.isPending && <button type="button" className="hp-text" disabled={access.isFetching}
        onClick={()=>void access.refetch()}>{t('Refresh')}</button>}
    </div>
    <div className="hp-top">
      <HoursTemplatePicker base={base} busy={!!busy} downloading={busy==='download'} download={download}/>
      <section className="card hours-upload">
        <h2><span>2</span>{t('Upload and check')}</h2>
        <p>{t('Fill in the Hours sheet. Use weekdays for permanent hours or enter dates for special hours.')}</p>
      <input ref={picker} type="file" hidden accept=".xlsx" onChange={e=>{const selected=e.target.files?.[0];e.target.value='';if(selected)void review(selected);}}/>
      <button type="button" className="hours-drop" disabled={!!busy} onClick={()=>picker.current?.click()}
        onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();if(e.dataTransfer.files[0])void review(e.dataTransfer.files[0]);}}>
        <svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>
        <strong>{busy==='review'?t('Checking stores and hours…'):file?.name || t('Upload completed Excel or drop it here')}</strong>
        <small>{file?t('Choose a different file'):t('Excel .xlsx · Up to 5 MB')}</small>
      </button>
      <p className="hours-preview-note">{t('Check the calendar and choose when the hours should take effect.')}</p>

        <BrandExamples key={taskTypeId} base={base}/>
        <HoursGuides key={taskTypeId+"-guides"} taskTypeId={taskTypeId}/>
      </section>
    </div>
    {error&&!original && <div className="error-banner" role="alert">{t(error)}</div>}
    {original && preview && <section ref={anchor} className="card hours-review hp-anchor">
      <div className="hp-between"><h2><span>3</span>{t('Review changes')}</h2>
        <button type="button" className="hp-text" disabled={!!busy} onClick={()=>picker.current?.click()}>{t('Choose a different file')}</button>
      </div>
      {original.simulation&&<p className="hp-sim">{t('Local simulation. Nothing will be sent to DiDi.')}</p>}
      {preview.ignored>0 && <p>{t(preview.ignored===1?'Skipped {n} row without changes.':'Skipped {n} rows without changes.',{n:preview.ignored})}</p>}
      {!!preview.skippedShops?.length && <SkippedShops rows={preview.skippedShops} empty={!preview.errors && !preview.groups.length}/>}
    {original.errors>0 && <div className="hours-errors" role="alert">
      <strong>{t(original.errors===1?'Fix {n} error and upload the corrected workbook.':'Fix {n} errors and upload the corrected workbook.',{n:original.errors})}</strong>
      {original.issues.map((issue,i)=><div key={i}><b>{issue.cell}</b> {t(issue.message)}</div>)}
      {original.errors>original.issues.length && <div>{t('Showing the first {n} errors.',{n:original.issues.length})}</div>}
    </div>}

      {hasRows&&<>
        <Impact groups={preview.groups}/>
        {!preview.errors && <HoursCoverage groups={preview.groups}/>}
        <aside className="hours-notice hp-warning" role="note">
          <strong>{t('Updating existing hours')}</strong> {examples.notice}
        </aside>
        <HoursTiming approvalRequired={approvalRequired} simulation={original.simulation} now={now} value={when} onChange={changeTime} disabled={!!busy} scheduleAt={instant}
          pending={validTime&&!timed&&!timingError} errors={timeIssues}/>
        {original.live&&when.later&&<p className="hours-notice">{t('Tequila checks scheduled updates every 5 minutes. A request for 09:02 can start at 09:05.')}</p>}
        <HoursCalendar groups={preview.groups} effectiveFrom={when.later&&validTime?when.date:undefined}/>
        <HoursDetails preview={preview}/>
        <div className="hours-confirm">
          {original.live||original.simulation ? <>
            <div className="hp-review-deadline" role="status">
              <strong>{t(!canRequest ? 'Request settings' : approvalRequired ? 'Approval deadline' : 'Direct submission')}</strong>
              <p>{t(!canRequest ? 'Check the notice at the top of this page before submitting.'
                : approvalRequired
                  ? when.later
                    ? 'Approval must arrive within 24 hours of the preview and before the scheduled time. Otherwise the request expires.'
                    : 'The reviewer has 24 hours from the preview. After approval, Tequila starts processing the changes.'
                  : original.simulation ? 'Local simulation. Nothing will be sent to DiDi.'
                  : when.later
                    ? 'Tequila will schedule the changes for all included stores. No reviewer will check them before they are sent to DiDi.'
                    : 'Tequila will start sending the changes for all included stores to DiDi without waiting for approval.')}</p>
            </div>
            <label><input type="checkbox" checked={consent} disabled={!!busy||!allowed} onChange={e=>setAgreedMode(e.target.checked ? approvalMode : null)}/>
              {t(approvalRequired || original.simulation
                ? 'I checked all changes, including closures and rows hidden by filters.'
                : 'I authorize sending all changes to DiDi without review, including closures and rows hidden by filters.')}</label>
            <button type="button" className="btn btn-primary" disabled={!!busy || !consent || !allowed} onClick={submit}>
              {t(busy==='confirm' ? 'Submitting…' : approvalRequired ? 'Send for approval'
                : original.simulation ? (when.later ? 'Schedule simulation' : 'Run simulation')
                : when.later ? 'Schedule update' : 'Send to DiDi now')}
            </button>
          </> : <strong>{t('Preview only. No tasks will be created or changes sent to DiDi.')}</strong>}
        </div>
      </>}
      {error && <div className="error-banner" role="alert">{t(error)}</div>}
    </section>}
    <HoursReviewFiles key={taskTypeId} taskTypeId={taskTypeId} revision={original}/>
    <details className="hours-reference">
      <summary>{t('Examples and common errors')}</summary>
      <HoursExamples/>
    </details>
  </div>;
}
