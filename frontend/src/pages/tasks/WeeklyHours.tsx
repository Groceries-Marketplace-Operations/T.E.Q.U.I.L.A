import { useMemo, useState } from 'react';
import { hoursGuide } from './hours-guide';
import { useHoursUi } from './hours-ui';

export type WeeklyCell = {hours:string; source:'brand'|'shop'|'exception';sourceRow:number};
type Brand = {brand:string;brandId:string;country:string;shops:{shopId:string;name:string|null;week?:WeeklyCell[]}[]};
const PAGE=40;

function timeLabel(value:string,t:(key:string)=>string) {
  if (value.toLowerCase()==='closed') return <span className="closed">{t('Closed')}</span>;
  if (value==='00:00-24:00' || value==='Open 24 hours') return <span className="weekly-all-day">{t('Open 24 hours')}</span>;
  return value.split(',').map(shift=><div key={shift}>{shift}</div>);
}

export function WeeklyReview({groups,merchant}:{groups:Brand[];merchant:boolean}) {
  const {t,locale,lang}=useHoursUi();
  const guide=hoursGuide(lang);
  const [filter,setFilter]=useState('');
  const [weekday,setWeekday]=useState(-1);
  const [closed,setClosed]=useState(false);
  const [exceptions,setExceptions]=useState(false);
  const [page,setPage]=useState(0);
  const stores=useMemo(()=>groups.flatMap(group=>group.shops.map(shop=>({
    ...shop,week:shop.week??[],brand:group.brand,brandId:group.brandId,country:group.country,
  }))),[groups]);
  const days=guide.days.map((label,i)=>({label,i})).filter(d=>weekday<0 || d.i===weekday);
  const visible=useMemo(()=>{
    const q=filter.trim().toLowerCase();
    return stores.filter(shop=>(!q || [shop.brand,shop.brandId,shop.name,shop.shopId].join(' ').toLowerCase().includes(q)) &&
      shop.week.some((d,i)=>(weekday<0 || weekday===i) && (!closed || d.hours==='CLOSED') && (!exceptions || d.source==='exception')));
  },[stores,filter,closed,weekday,exceptions]);
  const totals=useMemo(()=>{
    let closedDays=0, split=0, special=0;
    for (const shop of stores) for (const day of shop.week) {
      if(day.hours==='CLOSED') closedDays++;
      if(day.hours.includes(',')) split++;
      if(day.source==='exception') special++;
    }
    return {closedDays,split,special};
  },[stores]);
  return <>
    <div className="hours-metrics">
      {[[t('Brands'),groups.length],[t('Stores'),stores.length],[t('Days with breaks'),totals.split],[t('Closed days'),totals.closedDays],[t('Store exceptions'),totals.special]].map(([label,count])=>
        <span key={label}>{label}<strong>{count.toLocaleString(locale)}</strong></span>)}
    </div>
    <p>{t('Check each store before submitting for approval.')} {totals.special>0 && t('Highlighted days replace brand hours.')}
    </p>
    <div className="hours-tools">
      <input type="search" className="form-input" aria-label={t('Search changes')} placeholder={t('Search by store, brand or ID')} value={filter} onChange={e=>{setFilter(e.target.value);setPage(0);}}/>
      <select className="form-input" aria-label={t('Weekday')} value={weekday} onChange={e=>{setWeekday(Number(e.target.value));setPage(0);}}>
        <option value={-1}>{t('Full week')}</option>{guide.days.map((label,i)=><option value={i} key={label}>{label}</option>)}
      </select>
      <label><input type="checkbox" checked={closed} onChange={e=>{setClosed(e.target.checked);setPage(0);}}/> {t('Closures only')}</label>
      {!merchant && <label><input type="checkbox" checked={exceptions} onChange={e=>{setExceptions(e.target.checked);setPage(0);}}/> {t('Exceptions only')}</label>}
    </div>
    <div className="hours-table weekly-table weekly-preview"><table aria-label={t('Weekly changes')}>
      <thead><tr><th>{t('Store / Brand')}</th>{days.map(d=><th key={d.i}>{d.label}</th>)}</tr></thead>
      <tbody>{visible.slice(page*PAGE,(page+1)*PAGE).map(shop=>
        <tr key={shop.shopId}>
          <td><b>{shop.name || '—'}</b><small>{shop.shopId}</small><small title={t('Brand ID')+' '+shop.brandId}>{shop.brand} ({shop.country})</small></td>
          {days.map(({i})=>{
            const day=shop.week[i];
            return <td key={i} className={day.source==='exception'?'weekly-exception':''}>
              {timeLabel(day.hours,t)}
              <small title={{brand:t('Brand'),shop:t('Store'),exception:t('Store exception')}[day.source]}>{day.source==='exception'?t('Override'):t('Row')} {day.sourceRow}</small>
            </td>;
          })}
        </tr>)}
        {!visible.length && <tr><td colSpan={days.length+1}>{t('No matching stores')}</td></tr>}
      </tbody>
    </table></div>
    {visible.length>PAGE && <div className="hours-pager">
      <button type="button" className="btn btn-ghost" disabled={!page} onClick={()=>setPage(page-1)}>{t('Previous')}</button>
      {t('Page {n} of {total}',{n:page+1,total:Math.ceil(visible.length/PAGE)})}
      <button type="button" className="btn btn-ghost" disabled={(page+1)*PAGE>=visible.length} onClick={()=>setPage(page+1)}>{t('Next')}</button>
    </div>}
  </>;
}
